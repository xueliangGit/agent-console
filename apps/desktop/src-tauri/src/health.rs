use crate::logs::now_ms;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

struct CachedProbe<T> {
    value: Result<T, String>,
    expires_at: Instant,
}

pub struct ProbeCache<T> {
    entry: Mutex<Option<CachedProbe<T>>>,
}

impl<T: Clone> ProbeCache<T> {
    pub fn new() -> Self {
        Self {
            entry: Mutex::new(None),
        }
    }

    pub fn get_or_fetch<F>(&self, ok_ttl: Duration, err_ttl: Duration, fetch: F) -> Result<T, String>
    where
        F: FnOnce() -> Result<T, String>,
    {
        let now = Instant::now();
        if let Ok(guard) = self.entry.lock() {
            if let Some(entry) = guard.as_ref() {
                if entry.expires_at > now {
                    return entry.value.clone();
                }
            }
        }
        let value = fetch();
        let ttl = if value.is_ok() { ok_ttl } else { err_ttl };
        if let Ok(mut guard) = self.entry.lock() {
            *guard = Some(CachedProbe {
                value: value.clone(),
                expires_at: Instant::now() + ttl,
            });
        }
        value
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.entry.lock() {
            *guard = None;
        }
    }
}

impl<T: Clone> Default for ProbeCache<T> {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Clone, Debug, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HealthInfo {
    pub ok: bool,
    pub host_id: Option<String>,
    pub protocol_version: Option<String>,
    pub agent_version: Option<String>,
    pub name: Option<String>,
    pub adapters: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairingInfo {
    pub code: String,
    pub host_id: Option<String>,
    pub expires_at: i64,
    pub remaining_ms: i64,
    pub expired: bool,
}

pub fn pairing_remaining_ms(expires_at: i64, now: i64) -> i64 {
    (expires_at - now).max(0)
}

pub fn read_pairing(data_dir: &Path, now: i64) -> Option<PairingInfo> {
    let raw = fs::read_to_string(data_dir.join("pairing.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let code = value.get("code")?.as_str()?.to_string();
    let expires_at = value.get("expiresAt")?.as_i64()?;
    let host_id = value.get("hostId").and_then(|v| v.as_str()).map(|s| s.to_string());
    let remaining_ms = pairing_remaining_ms(expires_at, now);
    Some(PairingInfo {
        code,
        host_id,
        expires_at,
        remaining_ms,
        expired: remaining_ms == 0,
    })
}

fn decode_chunked(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut pos = 0;
    loop {
        let line_end = input[pos..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| "chunked 响应缺少长度行".to_string())?
            + pos;
        let size_text = String::from_utf8_lossy(&input[pos..line_end]);
        let size_text = size_text.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16).map_err(|_| format!("无效 chunk 长度: {size_text}"))?;
        pos = line_end + 2;
        if size == 0 {
            break;
        }
        if pos + size > input.len() {
            return Err("chunked 响应被截断".to_string());
        }
        out.extend_from_slice(&input[pos..pos + size]);
        pos += size;
        if input.get(pos..pos + 2) == Some(b"\r\n") {
            pos += 2;
        }
    }
    Ok(out)
}

pub fn parse_health_response(raw: &[u8]) -> Result<HealthInfo, String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "健康检查响应格式无效".to_string())?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or("");
    if !status_line.contains(" 200") {
        return Err(format!("健康检查返回非 200: {status_line}"));
    }
    let mut chunked = false;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("transfer-encoding") && value.to_lowercase().contains("chunked") {
                chunked = true;
            }
        }
    }
    let body_bytes = &raw[split + 4..];
    let body_vec = if chunked {
        decode_chunked(body_bytes)?
    } else {
        body_bytes.to_vec()
    };
    let value: serde_json::Value = serde_json::from_slice(&body_vec).map_err(|e| format!("健康检查 JSON 无效: {e}"))?;
    let ok = value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if !ok {
        return Err("Host 健康检查返回 ok=false".to_string());
    }
    let host = value.get("host");
    let host_id = value.get("hostId").and_then(|v| v.as_str()).map(|s| s.to_string());
    let protocol_version = value.get("protocolVersion").and_then(|v| match v {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    });
    let agent_version = host
        .and_then(|h| h.get("agentVersion"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let name = host
        .and_then(|h| h.get("name"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let adapters = value.get("adapters").cloned().unwrap_or(serde_json::Value::Null);
    Ok(HealthInfo {
        ok: true,
        host_id,
        protocol_version,
        agent_version,
        name,
        adapters,
    })
}

pub fn fetch_health(port: u16) -> Result<HealthInfo, String> {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream =
        TcpStream::connect_timeout(&addr, Duration::from_millis(500)).map_err(|e| format!("连接 Host 失败: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let request = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: application/json\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| format!("请求 Host 健康检查失败: {e}"))?;
    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取 Host 健康检查失败: {e}"))?;
    parse_health_response(&raw)
}

pub fn read_pairing_now(data_dir: &Path) -> Option<PairingInfo> {
    read_pairing(data_dir, now_ms())
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DeviceInfo {
    pub device_id: String,
    pub client_id: String,
    pub client_name: Option<String>,
    pub paired_at: i64,
    pub last_seen_at: i64,
    pub expires_at: i64,
    pub online: bool,
}

fn parse_http_response(raw: &[u8]) -> Result<(u16, Vec<u8>), String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "HTTP 响应格式无效".to_string())?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or("");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("HTTP 响应状态行无效: {status_line}"))?;
    let mut chunked = false;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("transfer-encoding") && value.to_lowercase().contains("chunked") {
                chunked = true;
            }
        }
    }
    let body_bytes = &raw[split + 4..];
    let body = if chunked {
        decode_chunked(body_bytes)?
    } else {
        body_bytes.to_vec()
    };
    Ok((status, body))
}

fn read_local_token(data_dir: &Path) -> Result<String, String> {
    let raw = fs::read_to_string(data_dir.join("local-token"))
        .map_err(|e| format!("读取本地鉴权令牌失败: {e}"))?;
    let token = raw.trim();
    if token.is_empty() {
        return Err("本地鉴权令牌为空".to_string());
    }
    Ok(token.to_string())
}

fn http_json_request(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
) -> Result<(u16, Vec<u8>), String> {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(800))
        .map_err(|e| format!("连接 Host 失败: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: application/json\r\nAuthorization: Bearer {token}\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| format!("请求 Host 失败: {e}"))?;
    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取 Host 响应失败: {e}"))?;
    parse_http_response(&raw)
}

fn error_message_from_body(body: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    match value.get("error") {
        Some(serde_json::Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(serde_json::Value::Object(obj)) => obj
            .get("message")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()),
        _ => None,
    }
}

fn parse_devices_body(body: &[u8]) -> Result<Vec<DeviceInfo>, String> {
    let value: serde_json::Value =
        serde_json::from_slice(body).map_err(|e| format!("设备列表 JSON 无效: {e}"))?;
    let raw_list = value.get("devices").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut devices = Vec::new();
    for raw in raw_list {
        match serde_json::from_value::<DeviceInfo>(raw) {
            Ok(device) if !device.device_id.is_empty() => devices.push(device),
            Ok(_) => {}
            Err(_) => {}
        }
    }
    Ok(devices)
}

pub fn fetch_devices(port: u16, data_dir: &Path) -> Result<Vec<DeviceInfo>, String> {
    let token = read_local_token(data_dir)?;
    let (status, body) = http_json_request(port, "GET", "/api/devices", &token)?;
    if status != 200 {
        let message = error_message_from_body(&body)
            .unwrap_or_else(|| format!("获取已连接设备失败 HTTP {status}"));
        return Err(message);
    }
    parse_devices_body(&body)
}

fn percent_encode_path_segment(input: &str) -> String {
    let mut out = String::new();
    for byte in input.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '~') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

pub fn revoke_device(port: u16, data_dir: &Path, device_id: &str) -> Result<(), String> {
    let id = device_id.trim();
    if id.is_empty() {
        return Err("缺少 deviceId".to_string());
    }
    let token = read_local_token(data_dir)?;
    let path = format!("/api/devices/{}", percent_encode_path_segment(id));
    let (status, body) = http_json_request(port, "DELETE", &path, &token)?;
    if status != 200 {
        let message = error_message_from_body(&body)
            .unwrap_or_else(|| format!("移除设备失败 HTTP {status}"));
        return Err(message);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn parses_plain_health_response() {
        let body = r#"{"ok":true,"hostId":"ac_host_1","protocolVersion":"1.0","host":{"name":"mac","agentVersion":"0.1.0"},"adapters":[{"id":"claude"}]}"#;
        let raw = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{}", body.len(), body);
        let info = parse_health_response(raw.as_bytes()).unwrap();
        assert!(info.ok);
        assert_eq!(info.host_id.as_deref(), Some("ac_host_1"));
        assert_eq!(info.agent_version.as_deref(), Some("0.1.0"));
        assert_eq!(info.name.as_deref(), Some("mac"));
        assert_eq!(info.protocol_version.as_deref(), Some("1.0"));
        assert_eq!(info.adapters.as_array().unwrap().len(), 1);
    }

    #[test]
    fn parses_chunked_health_response() {
        let body = r#"{"ok":true,"hostId":"ac_host_2"}"#;
        let raw = format!(
            "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            body.len(),
            body
        );
        let info = parse_health_response(raw.as_bytes()).unwrap();
        assert_eq!(info.host_id.as_deref(), Some("ac_host_2"));
    }

    #[test]
    fn parses_numeric_protocol_version() {
        let body = r#"{"ok":true,"hostId":"ac_host_3","protocolVersion":1}"#;
        let raw = format!("HTTP/1.1 200 OK\r\n\r\n{body}");
        let info = parse_health_response(raw.as_bytes()).unwrap();
        assert_eq!(info.protocol_version.as_deref(), Some("1"));
    }

    #[test]
    fn rejects_error_status_and_ok_false() {
        assert!(parse_health_response(b"HTTP/1.1 503 Unavailable\r\n\r\n").is_err());
        let body = r#"{"ok":false}"#;
        let raw = format!("HTTP/1.1 200 OK\r\n\r\n{body}");
        assert!(parse_health_response(raw.as_bytes()).is_err());
    }

    #[test]
    fn pairing_expiry_and_read() {
        assert_eq!(pairing_remaining_ms(1_000, 400), 600);
        assert_eq!(pairing_remaining_ms(1_000, 2_000), 0);
        let dir = std::env::temp_dir().join(format!("ac-pairing-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("pairing.json"),
            r#"{"hostId":"ac_host_1","code":"123456","createdAt":1000,"expiresAt":5000}"#,
        )
        .unwrap();
        let active = read_pairing(&dir, 2000).unwrap();
        assert_eq!(active.code, "123456");
        assert_eq!(active.host_id.as_deref(), Some("ac_host_1"));
        assert_eq!(active.remaining_ms, 3000);
        assert!(!active.expired);
        let expired = read_pairing(&dir, 6000).unwrap();
        assert!(expired.expired);
        assert_eq!(expired.remaining_ms, 0);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn parses_generic_http_response_and_devices_body() {
        let body = r#"{"devices":[{"deviceId":"dev_1","clientId":"c1","clientName":"iPhone","pairedAt":1000,"lastSeenAt":2000,"expiresAt":3000,"online":true}]}"#;
        let raw = format!(
            "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            body.len(),
            body
        );
        let (status, parsed_body) = parse_http_response(raw.as_bytes()).unwrap();
        assert_eq!(status, 200);
        let devices = parse_devices_body(&parsed_body).unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].device_id, "dev_1");
        assert_eq!(devices[0].client_name.as_deref(), Some("iPhone"));
        assert!(devices[0].online);
        let (err_status, err_body) =
            parse_http_response("HTTP/1.1 404 Not Found\r\n\r\n{\"error\":\"设备不存在\"}".as_bytes())
                .unwrap();
        assert_eq!(err_status, 404);
        assert_eq!(error_message_from_body(&err_body).as_deref(), Some("设备不存在"));
    }

    #[test]
    fn encodes_path_segments() {
        assert_eq!(percent_encode_path_segment("dev_abc-1.2"), "dev_abc-1.2");
        assert_eq!(percent_encode_path_segment("a/b c"), "a%2Fb%20c");
    }

    #[test]
    fn fetch_health_fails_fast_when_port_closed() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        assert!(fetch_health(port).is_err());
    }

    #[test]
    fn probe_cache_reuses_values_until_cleared() {
        let cache: ProbeCache<u32> = ProbeCache::new();
        let mut calls = 0;
        let first = cache
            .get_or_fetch(Duration::from_secs(30), Duration::from_secs(5), || {
                calls += 1;
                Ok(7)
            })
            .unwrap();
        let second = cache
            .get_or_fetch(Duration::from_secs(30), Duration::from_secs(5), || {
                calls += 1;
                Ok(9)
            })
            .unwrap();
        assert_eq!(first, 7);
        assert_eq!(second, 7);
        assert_eq!(calls, 1);
        cache.clear();
        let third = cache
            .get_or_fetch(Duration::from_secs(30), Duration::from_secs(5), || {
                calls += 1;
                Ok(9)
            })
            .unwrap();
        assert_eq!(third, 9);
        assert_eq!(calls, 2);
    }

    #[test]
    fn probe_cache_caches_errors_separately() {
        let cache: ProbeCache<u32> = ProbeCache::new();
        let mut calls = 0;
        let first = cache.get_or_fetch(Duration::from_secs(30), Duration::from_secs(5), || {
            calls += 1;
            Err("offline".to_string())
        });
        let second = cache.get_or_fetch(Duration::from_secs(30), Duration::from_secs(5), || {
            calls += 1;
            Ok(1)
        });
        assert_eq!(first, Err("offline".to_string()));
        assert_eq!(second, Err("offline".to_string()));
        assert_eq!(calls, 1);
    }
}
