use std::env;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchCandidate {
    pub program: String,
    pub args: Vec<String>,
    pub is_browser: bool,
}

pub fn console_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/")
}

pub fn friendly_open_failure(url: &str) -> String {
    format!("没找到默认浏览器，请手动打开 {url}")
}

fn candidate(program: &str, args: &[&str], is_browser: bool) -> LaunchCandidate {
    LaunchCandidate {
        program: program.to_string(),
        args: args.iter().map(|value| value.to_string()).collect(),
        is_browser,
    }
}

#[cfg(target_os = "linux")]
pub fn launch_candidates(url: &str, is_root: bool) -> Vec<LaunchCandidate> {
    let mut candidates = vec![
        candidate("xdg-open", &[url], false),
        candidate("gio", &["open", url], false),
    ];
    let browsers = [
        "chromium",
        "chromium-browser",
        "google-chrome",
        "google-chrome-stable",
        "chrome",
        "microsoft-edge",
        "microsoft-edge-stable",
        "firefox",
        "firefox-esr",
        "brave-browser",
        "vivaldi",
        "opera",
        "epiphany",
        "falkon",
    ];
    for browser in browsers {
        let needs_no_sandbox = is_root
            && matches!(
                browser,
                "chromium"
                    | "chromium-browser"
                    | "google-chrome"
                    | "google-chrome-stable"
                    | "chrome"
                    | "microsoft-edge"
                    | "microsoft-edge-stable"
            );
        let mut args = Vec::new();
        if needs_no_sandbox {
            args.push("--no-sandbox".to_string());
        }
        args.push(url.to_string());
        candidates.push(LaunchCandidate {
            program: browser.to_string(),
            args,
            is_browser: true,
        });
    }
    candidates
}

#[cfg(target_os = "macos")]
pub fn launch_candidates(url: &str, _is_root: bool) -> Vec<LaunchCandidate> {
    vec![candidate("open", &[url], false)]
}

#[cfg(target_os = "windows")]
pub fn launch_candidates(url: &str, _is_root: bool) -> Vec<LaunchCandidate> {
    vec![
        candidate("cmd", &["/C", "start", "", url], false),
        candidate("rundll32", &["url.dll,FileProtocolHandler", url], false),
    ]
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
pub fn launch_candidates(url: &str, _is_root: bool) -> Vec<LaunchCandidate> {
    vec![candidate("xdg-open", &[url], false)]
}

pub fn is_root_user() -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

pub fn find_program(name: &str) -> Option<PathBuf> {
    if name.contains('/') || name.contains('\\') {
        let candidate = PathBuf::from(name);
        return is_executable_file(&candidate).then_some(candidate);
    }
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_executable_file(path: &std::path::Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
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

pub fn open_url_with<E, F>(
    url: &str,
    is_root: bool,
    mut exists: E,
    mut launch: F,
) -> Result<String, String>
where
    E: FnMut(&str) -> bool,
    F: FnMut(&LaunchCandidate) -> bool,
{
    for candidate in launch_candidates(url, is_root) {
        if !exists(&candidate.program) {
            continue;
        }
        if launch(&candidate) {
            return Ok(candidate.program);
        }
    }
    Err(friendly_open_failure(url))
}

fn spawn_candidate(candidate: &LaunchCandidate) -> bool {
    let mut command = Command::new(&candidate.program);
    command
        .args(&candidate.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let Ok(mut child) = command.spawn() else {
        return false;
    };
    let attempts = if candidate.is_browser { 12 } else { 24 };
    for _ in 0..attempts {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(_) => return false,
        }
    }
    thread::spawn(move || {
        let _ = child.wait();
    });
    true
}

pub struct OpenFailure {
    pub friendly: String,
    pub attempted: Vec<String>,
}

pub fn open_url(url: &str) -> Result<String, OpenFailure> {
    let is_root = is_root_user();
    let mut technical = Vec::new();
    for candidate in launch_candidates(url, is_root) {
        if find_program(&candidate.program).is_none() {
            continue;
        }
        if spawn_candidate(&candidate) {
            return Ok(candidate.program);
        }
        technical.push(candidate.program.clone());
    }
    Err(OpenFailure {
        friendly: friendly_open_failure(url),
        attempted: technical,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn console_url_is_loopback_without_token() {
        let url = console_url(8787);
        assert_eq!(url, "http://127.0.0.1:8787/");
        assert!(!url.contains("token"));
        assert!(!url.contains("0.0.0.0"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn candidate_chain_tries_system_openers_then_browsers() {
        let url = console_url(8787);
        let candidates = launch_candidates(&url, false);
        let programs: Vec<&str> = candidates.iter().map(|c| c.program.as_str()).collect();
        assert_eq!(programs[0], "xdg-open");
        assert_eq!(programs[1], "gio");
        assert_eq!(candidates[1].args, vec!["open".to_string(), url.clone()]);
        for browser in [
            "chromium",
            "google-chrome",
            "chrome",
            "firefox",
            "microsoft-edge",
        ] {
            assert!(programs.contains(&browser), "缺少浏览器候选 {browser}");
        }
        let chrome = candidates
            .iter()
            .find(|c| c.program == "chromium")
            .unwrap();
        assert_eq!(chrome.args, vec![url.clone()]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn root_launch_adds_no_sandbox_only_for_chromium_like_browsers() {
        let url = console_url(8787);
        let candidates = launch_candidates(&url, true);
        let chromium = candidates.iter().find(|c| c.program == "chromium").unwrap();
        assert_eq!(
            chromium.args,
            vec!["--no-sandbox".to_string(), url.clone()]
        );
        let firefox = candidates.iter().find(|c| c.program == "firefox").unwrap();
        assert_eq!(firefox.args, vec![url.clone()]);
        let xdg = candidates.iter().find(|c| c.program == "xdg-open").unwrap();
        assert_eq!(xdg.args, vec![url]);
    }

    #[test]
    fn open_url_falls_back_until_a_candidate_succeeds() {
        let url = console_url(8787);
        let mut tried = Vec::new();
        let result = open_url_with(
            &url,
            false,
            |program| program == "gio" || program == "chromium",
            |candidate| {
                tried.push(candidate.program.clone());
                candidate.program == "chromium"
            },
        )
        .unwrap();
        assert_eq!(result, "chromium");
        assert_eq!(tried, vec!["gio".to_string(), "chromium".to_string()]);
    }

    #[test]
    fn open_url_failure_message_is_friendly_and_has_no_technical_details() {
        let url = console_url(8787);
        let err = open_url_with(&url, false, |_| false, |_| false).unwrap_err();
        assert_eq!(err, "没找到默认浏览器，请手动打开 http://127.0.0.1:8787/");
        assert!(!err.contains("ExitStatus"));
        assert!(!err.contains("gio"));
        for candidate in launch_candidates(&url, false) {
            assert!(!err.contains(&candidate.program));
        }
    }
}
