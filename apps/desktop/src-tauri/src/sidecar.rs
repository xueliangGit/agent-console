use crate::config::{host_env, DesktopConfig};
use crate::logs::{append_log, now_ms};
use crate::paths::UserPaths;
use std::env;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct HostLaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub envs: Vec<(String, String)>,
    pub cwd: Option<PathBuf>,
}

impl HostLaunchSpec {
    pub fn from_config(config: &DesktopConfig, paths: &UserPaths, resource_root: &Path) -> Result<Self, String> {
        let main = resource_root.join("host-agent").join("dist").join("main.js");
        if !main.is_file() {
            return Err(format!(
                "未找到 Host Agent 运行文件: {}（请先执行 prepare:host）",
                main.display()
            ));
        }
        let hook_script = resource_root.join("scripts").join("claude-hook-forwarder.mjs");
        if !hook_script.is_file() {
            return Err(format!(
                "未找到 Claude hooks 转发脚本: {}（请重新执行 prepare:host）",
                hook_script.display()
            ));
        }
        let node = resolve_node_binary(resource_root)?;
        if node.starts_with(resource_root) {
            ensure_executable(&node);
        }
        Ok(Self {
            program: node,
            args: vec![main.to_string_lossy().to_string()],
            envs: host_env(config, paths),
            cwd: Some(resource_root.to_path_buf()),
        })
    }
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn ensure_executable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(path) {
            let mut perms = meta.permissions();
            if perms.mode() & 0o111 == 0 {
                perms.set_mode(perms.mode() | 0o755);
                let _ = fs::set_permissions(path, perms);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn build_host_path(program: &Path, current_path: Option<&std::ffi::OsStr>, home: Option<&str>) -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(parent) = program.parent() {
        if !parent.as_os_str().is_empty() {
            dirs.push(parent.to_path_buf());
        }
    }
    if let Some(current) = current_path {
        dirs.extend(env::split_paths(current).filter(|p| !p.as_os_str().is_empty()));
    }
    #[cfg(not(windows))]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        if let Some(home) = home {
            for suffix in [
                ".local/bin",
                "Library/pnpm",
                ".npm-global/bin",
                ".local/share/pnpm",
            ] {
                dirs.push(Path::new(home).join(suffix));
            }
        }
    }
    #[cfg(windows)]
    {
        let _ = home;
    }
    let mut unique: Vec<PathBuf> = Vec::new();
    for dir in dirs {
        if !unique.contains(&dir) {
            unique.push(dir);
        }
    }
    env::join_paths(&unique).unwrap_or_else(|_| {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let joined = unique
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join(sep);
        std::ffi::OsString::from(joined)
    })
}

pub fn resolve_node_binary(resource_root: &Path) -> Result<PathBuf, String> {
    let mut candidates = vec![resource_root.join("node").join("bin").join("node")];
    if cfg!(windows) {
        candidates.insert(0, resource_root.join("node").join("node.exe"));
    } else {
        candidates.push(resource_root.join("node").join("node"));
    }
    if let Ok(override_bin) = env::var("AGENT_CONSOLE_NODE_BIN") {
        let trimmed = override_bin.trim();
        if !trimmed.is_empty() {
            candidates.insert(0, PathBuf::from(trimmed));
        }
    }
    for candidate in candidates {
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    find_in_path(exe).ok_or_else(|| "未找到内置 Node 22 运行时，也未在 PATH 中找到 node".to_string())
}

pub fn resolve_resource_root(resource_dir: &Path, dev_resources: &Path) -> PathBuf {
    if resource_dir == dev_resources {
        return dev_resources.to_path_buf();
    }
    let candidates = [
        resource_dir.join("resources"),
        resource_dir.to_path_buf(),
        dev_resources.to_path_buf(),
    ];
    for candidate in candidates {
        if candidate.join("host-agent").join("dist").join("main.js").is_file() {
            return candidate;
        }
    }
    resource_dir.join("resources")
}

pub struct SidecarManager {
    child: Mutex<Option<Child>>,
    started_at_ms: Mutex<Option<i64>>,
    log_path: PathBuf,
}

impl SidecarManager {
    pub fn new(log_path: PathBuf) -> Self {
        Self {
            child: Mutex::new(None),
            started_at_ms: Mutex::new(None),
            log_path,
        }
    }

    pub fn log_path(&self) -> &Path {
        &self.log_path
    }

    pub fn start(&self, spec: &HostLaunchSpec) -> Result<u32, String> {
        let mut guard = self.child.lock().map_err(|_| "Host 进程锁已损坏".to_string())?;
        if let Some(existing) = guard.as_mut() {
            match existing.try_wait() {
                Ok(None) => return Ok(existing.id()),
                Ok(Some(_)) | Err(_) => {
                    *guard = None;
                    if let Ok(mut started) = self.started_at_ms.lock() {
                        *started = None;
                    }
                }
            }
        }
        if let Some(parent) = self.log_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let log = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log_path)
            .map_err(|e| format!("打开 Host 日志失败: {e}"))?;
        let log_err = log.try_clone().map_err(|e| format!("复制 Host 日志句柄失败: {e}"))?;
        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .stdin(Stdio::null())
            .stdout(Stdio::from(log))
            .stderr(Stdio::from(log_err));
        if let Some(cwd) = &spec.cwd {
            cmd.current_dir(cwd);
        }
        for (key, _) in env::vars_os() {
            let key_text = key.to_string_lossy();
            if key_text.starts_with("AGENT_CONSOLE_")
                || key_text == "NODE_OPTIONS"
                || key_text == "NODE_PATH"
                || key_text == "ELECTRON_RUN_AS_NODE"
            {
                cmd.env_remove(&key);
            }
        }
        let current_path = env::var_os("PATH");
        let home = env::var("HOME").ok();
        cmd.env(
            "PATH",
            build_host_path(&spec.program, current_path.as_deref(), home.as_deref()),
        );
        for (key, value) in &spec.envs {
            cmd.env(key, value);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setpgid(0, 0) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let child = cmd.spawn().map_err(|e| format!("启动 Host Agent 失败: {e}"))?;
        let pid = child.id();
        *guard = Some(child);
        if let Ok(mut started) = self.started_at_ms.lock() {
            *started = Some(now_ms());
        }
        append_log(
            &self.log_path,
            &format!("[desktop] 启动 Host Agent pid={pid} program={}", spec.program.display()),
        );
        Ok(pid)
    }

    pub fn pid(&self) -> Option<u32> {
        let mut guard = self.child.lock().ok()?;
        if let Some(child) = guard.as_mut() {
            match child.try_wait() {
                Ok(None) => return Some(child.id()),
                Ok(Some(_)) | Err(_) => {
                    *guard = None;
                    if let Ok(mut started) = self.started_at_ms.lock() {
                        *started = None;
                    }
                }
            }
        }
        None
    }

    pub fn is_running(&self) -> bool {
        self.pid().is_some()
    }

    pub fn uptime_ms(&self) -> Option<i64> {
        if self.pid().is_none() {
            return None;
        }
        self.started_at_ms
            .lock()
            .ok()
            .and_then(|v| *v)
            .map(|started| (now_ms() - started).max(0))
    }

    pub fn stop(&self) -> Option<i32> {
        let mut guard = match self.child.lock() {
            Ok(g) => g,
            Err(_) => return None,
        };
        let mut child = guard.take()?;
        if let Ok(mut started) = self.started_at_ms.lock() {
            *started = None;
        }
        #[cfg(unix)]
        {
            let pgid = child.id() as i32;
            unsafe {
                libc::kill(-pgid, libc::SIGTERM);
                libc::kill(pgid, libc::SIGTERM);
            }
        }
        #[cfg(windows)]
        {
            kill_windows_process_tree(child.id());
            let _ = child.kill();
        }
        for _ in 0..50 {
            match child.try_wait() {
                Ok(Some(status)) => {
                    return finish_stop(&self.log_path, status.code());
                }
                Ok(None) => thread::sleep(Duration::from_millis(100)),
                Err(_) => break,
            }
        }
        #[cfg(unix)]
        {
            let pgid = child.id() as i32;
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
                libc::kill(pgid, libc::SIGKILL);
            }
        }
        #[cfg(windows)]
        {
            kill_windows_process_tree(child.id());
        }
        let _ = child.kill();
        let exit_code = child.wait().ok().and_then(|status| status.code());
        finish_stop(&self.log_path, exit_code)
    }
}

#[cfg(windows)]
fn kill_windows_process_tree(pid: u32) {
    let pid_text = pid.to_string();
    let _ = Command::new("taskkill")
        .args(["/PID", pid_text.as_str(), "/T", "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn finish_stop(log_path: &Path, exit_code: Option<i32>) -> Option<i32> {
    append_log(log_path, &format!("[desktop] Host Agent 已停止 code={exit_code:?}"));
    exit_code
}

impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logs::append_log;
    use std::fs;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "ac-desktop-sidecar-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolves_resource_root_from_candidates() {
        let root = temp_dir("resolve");
        let resource_dir = root.join("bundled");
        let dev = root.join("dev-resources");
        fs::create_dir_all(resource_dir.join("resources/host-agent/dist")).unwrap();
        fs::write(resource_dir.join("resources/host-agent/dist/main.js"), "//").unwrap();
        assert_eq!(
            resolve_resource_root(&resource_dir, &dev),
            resource_dir.join("resources")
        );
        let root_dir_layout = root.join("alt");
        fs::create_dir_all(root_dir_layout.join("host-agent/dist")).unwrap();
        fs::write(root_dir_layout.join("host-agent/dist/main.js"), "//").unwrap();
        assert_eq!(resolve_resource_root(&root_dir_layout, &dev), root_dir_layout);
        assert_eq!(resolve_resource_root(&dev, &dev), dev);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn builds_launch_spec_with_bundled_node() {
        let root = temp_dir("spec");
        let resources = root.join("resources");
        fs::create_dir_all(resources.join("host-agent/dist")).unwrap();
        fs::write(resources.join("host-agent/dist/main.js"), "//").unwrap();
        fs::create_dir_all(resources.join("scripts")).unwrap();
        fs::write(resources.join("scripts/claude-hook-forwarder.mjs"), "//").unwrap();
        fs::create_dir_all(resources.join("node/bin")).unwrap();
        let node = resources.join("node/bin/node");
        fs::write(&node, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let paths = UserPaths::from_root(root.join("user"));
        let spec = HostLaunchSpec::from_config(&DesktopConfig::default(), &paths, &resources).unwrap();
        assert_eq!(spec.program, node);
        assert_eq!(spec.args.len(), 1);
        assert!(spec.args[0].ends_with("host-agent/dist/main.js"));
        assert!(spec.envs.contains(&("AGENT_CONSOLE_AUTOSTART".into(), "1".into())));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn host_path_prepends_node_dir_and_keeps_extra_dirs() {
        let program = PathBuf::from("/Applications/Agent Console.app/Contents/Resources/node/bin/node");
        let node_dir = PathBuf::from("/Applications/Agent Console.app/Contents/Resources/node/bin");
        let current = env::join_paths(["/usr/bin", "/bin", "/usr/bin"]).unwrap();
        let out = build_host_path(
            &program,
            Some(current.as_os_str()),
            Some("/Users/tester"),
        );
        let dirs: Vec<PathBuf> = env::split_paths(&out).collect();
        assert_eq!(dirs[0], node_dir);
        assert_eq!(dirs.iter().filter(|p| **p == PathBuf::from("/usr/bin")).count(), 1);
        assert!(dirs.contains(&PathBuf::from("/bin")));
        #[cfg(not(windows))]
        {
            for expected in [
                "/opt/homebrew/bin",
                "/usr/local/bin",
                "/Users/tester/.local/bin",
                "/Users/tester/Library/pnpm",
                "/Users/tester/.npm-global/bin",
                "/Users/tester/.local/share/pnpm",
            ] {
                assert!(
                    dirs.iter().any(|p| p == Path::new(expected)),
                    "missing PATH entry: {expected}"
                );
            }
        }
    }

    #[test]
    fn host_path_deduplicates_node_dir_already_in_path() {
        let program = PathBuf::from("/opt/bundled/node/bin/node");
        let current = env::join_paths(["/usr/bin", "/opt/bundled/node/bin"]).unwrap();
        let out = build_host_path(&program, Some(current.as_os_str()), None);
        let dirs: Vec<PathBuf> = env::split_paths(&out).collect();
        assert_eq!(dirs[0], PathBuf::from("/opt/bundled/node/bin"));
        assert_eq!(
            dirs.iter().filter(|p| **p == PathBuf::from("/opt/bundled/node/bin")).count(),
            1
        );
    }

    #[test]
    fn launch_spec_missing_host_asset_errors() {
        let root = temp_dir("missing-asset");
        let err = HostLaunchSpec::from_config(&DesktopConfig::default(), &UserPaths::from_root(&root), &root)
            .unwrap_err();
        assert!(err.contains("未找到 Host Agent"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn launch_spec_missing_node_errors() {
        let root = temp_dir("missing-node");
        fs::create_dir_all(root.join("host-agent/dist")).unwrap();
        fs::write(root.join("host-agent/dist/main.js"), "//").unwrap();
        fs::create_dir_all(root.join("scripts")).unwrap();
        fs::write(root.join("scripts/claude-hook-forwarder.mjs"), "//").unwrap();
        let result = HostLaunchSpec::from_config(&DesktopConfig::default(), &UserPaths::from_root(&root), &root);
        match result {
            Ok(spec) => assert_ne!(spec.program, root.join("node/bin/node")),
            Err(err) => assert!(err.contains("Node 22")),
        }
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn launch_spec_missing_hook_script_errors() {
        let root = temp_dir("missing-hook");
        fs::create_dir_all(root.join("host-agent/dist")).unwrap();
        fs::write(root.join("host-agent/dist/main.js"), "//").unwrap();
        let err = HostLaunchSpec::from_config(&DesktopConfig::default(), &UserPaths::from_root(&root), &root)
            .unwrap_err();
        assert!(err.contains("claude-hook-forwarder.mjs"));
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn sidecar_lifecycle_start_idempotent_and_stop() {
        let root = temp_dir("lifecycle");
        let log_path = root.join("logs/host.log");
        append_log(&log_path, "boot");
        let manager = SidecarManager::new(log_path.clone());
        assert!(!manager.is_running());
        assert!(manager.pid().is_none());
        let spec = HostLaunchSpec {
            program: PathBuf::from("/bin/sh"),
            args: vec!["-c".into(), "exec sleep 30".into()],
            envs: vec![],
            cwd: Some(root.clone()),
        };
        let pid = manager.start(&spec).unwrap();
        assert!(manager.is_running());
        assert_eq!(manager.pid(), Some(pid));
        assert_eq!(manager.start(&spec).unwrap(), pid);
        assert!(manager.uptime_ms().is_some());
        let started = std::time::Instant::now();
        manager.stop();
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(!manager.is_running());
        assert!(manager.uptime_ms().is_none());
        let log_text = fs::read_to_string(&log_path).unwrap();
        assert!(log_text.contains("启动 Host Agent"));
        assert!(log_text.contains("已停止"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn sidecar_spawn_failure_returns_error() {
        let root = temp_dir("spawn-fail");
        let manager = SidecarManager::new(root.join("host.log"));
        let spec = HostLaunchSpec {
            program: root.join("does-not-exist"),
            args: vec![],
            envs: vec![],
            cwd: None,
        };
        assert!(manager.start(&spec).is_err());
        assert!(!manager.is_running());
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    fn process_alive(pid: i32) -> bool {
        if unsafe { libc::kill(pid, 0) } != 0 {
            return false;
        }
        if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
            if let Some(idx) = stat.rfind(')') {
                if let Some(state) = stat[idx + 1..].trim_start().chars().next() {
                    if state == 'Z' || state == 'X' {
                        return false;
                    }
                }
            }
        }
        true
    }

    #[cfg(unix)]
    #[test]
    fn sidecar_stop_terminates_process_group_children() {
        let root = temp_dir("group");
        let log_path = root.join("logs/host.log");
        let pid_file = root.join("desc.pid");
        let manager = SidecarManager::new(log_path);
        let script = format!("sleep 30 & echo $! > '{}'; wait", pid_file.display());
        let spec = HostLaunchSpec {
            program: PathBuf::from("/bin/sh"),
            args: vec!["-c".into(), script],
            envs: vec![],
            cwd: Some(root.clone()),
        };
        manager.start(&spec).unwrap();
        let mut descendant = None;
        for _ in 0..100 {
            if let Ok(text) = fs::read_to_string(&pid_file) {
                if let Ok(pid) = text.trim().parse::<i32>() {
                    descendant = Some(pid);
                    break;
                }
            }
            thread::sleep(Duration::from_millis(50));
        }
        let descendant = descendant.expect("应记录子进程 pid");
        assert!(process_alive(descendant));
        manager.stop();
        let mut gone = false;
        for _ in 0..100 {
            if !process_alive(descendant) {
                gone = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        if !gone {
            unsafe {
                libc::kill(descendant, libc::SIGKILL);
            }
        }
        assert!(gone, "停止 Host 后应清理其子进程");
        let _ = fs::remove_dir_all(root);
    }
}
