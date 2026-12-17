use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn append_log(path: &Path, message: &str) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "[{}] {}", now_ms(), message);
    }
}

pub fn tail_lines(path: &Path, max_lines: usize, max_bytes: usize) -> String {
    if max_lines == 0 || !path.exists() {
        return String::new();
    }
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return String::new(),
    };
    let len = meta.len();
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return String::new(),
    };
    let start = len.saturating_sub(max_bytes as u64);
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    if file.read_to_end(&mut buf).is_err() {
        return String::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<&str> = text.lines().collect();
    if lines.len() > max_lines {
        lines = lines.split_off(lines.len() - max_lines);
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ac-desktop-log-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir.join("test.log")
    }

    #[test]
    fn append_and_tail_lines() {
        let path = temp_file("tail");
        for i in 0..10 {
            append_log(&path, &format!("line-{i}"));
        }
        let tail = tail_lines(&path, 3, 64 * 1024);
        let lines: Vec<&str> = tail.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[2].ends_with("line-9"));
        assert!(lines[0].ends_with("line-7"));
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn missing_file_returns_empty() {
        let path = temp_file("missing");
        let _ = fs::remove_file(&path);
        assert_eq!(tail_lines(&path, 10, 1024), "");
    }

    #[test]
    fn byte_cap_keeps_newest_content() {
        let path = temp_file("bytes");
        for i in 0..50 {
            append_log(&path, &format!("payload-{i:04}-abcdefghijklmnopqrstuvwxyz"));
        }
        let tail = tail_lines(&path, 100, 120);
        assert!(tail.len() <= 120);
        assert!(tail.ends_with("payload-0049-abcdefghijklmnopqrstuvwxyz"));
    }
}
