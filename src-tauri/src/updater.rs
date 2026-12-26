use std::ffi::c_void;
use std::fs::{self, File};
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use windows::core::PCWSTR;
use windows::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryHeaders,
    WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetOption,
    WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_REFRESH, WINHTTP_FLAG_SECURE,
    WINHTTP_OPTION_REDIRECT_POLICY, WINHTTP_OPTION_REDIRECT_POLICY_NEVER,
    WINHTTP_QUERY_CONTENT_LENGTH, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_LOCATION,
    WINHTTP_QUERY_STATUS_CODE,
};

pub const MANIFEST_URL: &str =
    "https://github.com/Spandan-0230/nexus-client/releases/latest/download/latest.json";

const ALLOWED_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
const MAX_REDIRECTS: usize = 5;
const MAX_MANIFEST_BYTES: usize = 256 * 1024;
const MAX_UPDATE_BYTES: u64 = 100 * 1024 * 1024;
const MIN_EXE_BYTES: u64 = 200 * 1024;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DETACHED_PROCESS: u32 = 0x0000_0008;

#[derive(Debug, Clone, Deserialize)]
pub struct ManifestPlatformEntry {
    pub url: String,
    pub sha256: String,
    #[serde(default)]
    pub size: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub version: String,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    pub platforms: std::collections::HashMap<String, ManifestPlatformEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub download_url: Option<String>,
    pub sha256: Option<String>,
    pub size: u64,
    pub notes: String,
    pub published_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgressEvent {
    stage: &'static str,
    downloaded_bytes: u64,
    total_bytes: u64,
    percent: u8,
}

struct WinHttpHandle(*mut c_void);
impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = WinHttpCloseHandle(self.0);
            }
        }
    }
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn parse_https_url(url: &str) -> Result<(String, u16, String), String> {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .ok_or_else(|| "Update URL must use HTTPS.".to_string())?;
    if rest.contains('@') || rest.chars().any(|c| c.is_whitespace()) {
        return Err("Invalid characters in update URL.".to_string());
    }
    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => {
            let parsed = p.parse::<u16>().map_err(|_| "Invalid port in update URL.".to_string())?;
            (h.to_ascii_lowercase(), parsed)
        }
        None => (authority.to_ascii_lowercase(), 443),
    };
    if !ALLOWED_HOSTS.contains(&host.as_str()) {
        return Err(format!("Blocked untrusted update host: {host}"));
    }
    Ok((host, port, path_and_query.to_string()))
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_semver(v: &str) -> Vec<u64> {
    v.trim()
        .trim_start_matches(['v', 'V'])
        .split(['-', '+'])
        .next()
        .unwrap_or("0")
        .split('.')
        .map(|part| part.parse::<u64>().unwrap_or(0))
        .collect()
}

fn is_newer_version(remote: &str, current: &str) -> bool {
    let a = parse_semver(remote);
    let b = parse_semver(current);
    let len = a.len().max(b.len());
    for i in 0..len {
        let av = *a.get(i).unwrap_or(&0);
        let bv = *b.get(i).unwrap_or(&0);
        if av != bv {
            return av > bv;
        }
    }
    false
}

fn query_status_code(hrequest: *mut c_void) -> Result<u32, String> {
    let mut status: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;
    unsafe {
        WinHttpQueryHeaders(
            hrequest,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some((&mut status as *mut u32) as *mut c_void),
            &mut size,
            std::ptr::null_mut(),
        )
        .map_err(|e| format!("Failed to read HTTP status: {e}"))?;
    }
    Ok(status)
}

fn query_content_length(hrequest: *mut c_void) -> u64 {
    let mut buf = [0u16; 64];
    let mut size = (buf.len() * 2) as u32;
    let ok = unsafe {
        WinHttpQueryHeaders(
            hrequest,
            WINHTTP_QUERY_CONTENT_LENGTH,
            PCWSTR::null(),
            Some(buf.as_mut_ptr() as *mut c_void),
            &mut size,
            std::ptr::null_mut(),
        )
    };
    if ok.is_ok() {
        let chars = (size as usize) / 2;
        String::from_utf16_lossy(&buf[..chars])
            .trim_matches('\0')
            .trim()
            .parse::<u64>()
            .unwrap_or(0)
    } else {
        0
    }
}

fn query_location_header(hrequest: *mut c_void) -> Result<String, String> {
    let mut buf = vec![0u16; 2048];
    let mut size = (buf.len() * 2) as u32;
    unsafe {
        WinHttpQueryHeaders(
            hrequest,
            WINHTTP_QUERY_LOCATION,
            PCWSTR::null(),
            Some(buf.as_mut_ptr() as *mut c_void),
            &mut size,
            std::ptr::null_mut(),
        )
        .map_err(|e| format!("Missing redirect Location header: {e}"))?;
    }
    let chars = (size as usize) / 2;
    Ok(String::from_utf16_lossy(&buf[..chars])
        .trim_matches('\0')
        .trim()
        .to_string())
}

fn open_get_stream(
    initial_url: &str,
) -> Result<(WinHttpHandle, WinHttpHandle, WinHttpHandle, u64), String> {
    let agent = to_wide_null("Nexus-Client-Updater/1.0");
    let session_ptr = unsafe {
        WinHttpOpen(
            PCWSTR(agent.as_ptr()),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        )
    };
    if session_ptr.is_null() {
        return Err("Failed to initialize Windows HTTP session.".to_string());
    }
    let session = WinHttpHandle(session_ptr);

    let mut current_url = initial_url.to_string();
    for _ in 0..=MAX_REDIRECTS {
        let (host, port, path) = parse_https_url(&current_url)?;
        let host_w = to_wide_null(&host);
        let path_w = to_wide_null(&path);
        let verb_w = to_wide_null("GET");

        let connect_ptr = unsafe { WinHttpConnect(session.0, PCWSTR(host_w.as_ptr()), port, 0) };
        if connect_ptr.is_null() {
            return Err(format!("Failed to connect to {host}."));
        }
        let connect = WinHttpHandle(connect_ptr);

        let req_ptr = unsafe {
            WinHttpOpenRequest(
                connect.0,
                PCWSTR(verb_w.as_ptr()),
                PCWSTR(path_w.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                std::ptr::null(),
                WINHTTP_FLAG_SECURE | WINHTTP_FLAG_REFRESH,
            )
        };
        if req_ptr.is_null() {
            return Err("Failed to open update HTTP request.".to_string());
        }
        let request = WinHttpHandle(req_ptr);

        // Disable automatic redirects so every hop is re-validated against ALLOWED_HOSTS + HTTPS.
        let policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER.to_ne_bytes();
        let _ = unsafe {
            WinHttpSetOption(Some(request.0), WINHTTP_OPTION_REDIRECT_POLICY, Some(&policy))
        };

        let headers = to_wide_null("Cache-Control: no-cache\r\n");
        let headers_slice = &headers[..headers.len() - 1];
        unsafe {
            WinHttpSendRequest(request.0, Some(headers_slice), None, 0, 0, 0)
                .map_err(|e| format!("Network request failed: {e}"))?;
            WinHttpReceiveResponse(request.0, std::ptr::null_mut())
                .map_err(|e| format!("No response from update server: {e}"))?;
        }

        let status = query_status_code(request.0)?;
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let next_loc = query_location_header(request.0)?;
            if next_loc.starts_with("https://") {
                current_url = next_loc;
                continue;
            }
            if next_loc.starts_with('/') {
                current_url = format!("https://{host}{next_loc}");
                continue;
            }
            return Err("Blocked invalid or insecure redirect during update.".to_string());
        }

        if status == 404 {
            return Err("No published release found yet.".to_string());
        }
        if status < 200 || status >= 300 {
            return Err(format!("Update server returned HTTP {status}."));
        }

        let content_len = query_content_length(request.0);
        return Ok((session, connect, request, content_len));
    }

    Err("Too many redirects while checking for updates.".to_string())
}

fn fetch_manifest_bytes() -> Result<Vec<u8>, String> {
    let (_session, _connect, request, content_len) = open_get_stream(MANIFEST_URL)?;
    if content_len > MAX_MANIFEST_BYTES as u64 {
        return Err("Update manifest exceeds size limit.".to_string());
    }
    let mut data = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let mut read: u32 = 0;
        unsafe {
            WinHttpReadData(
                request.0,
                buf.as_mut_ptr() as *mut c_void,
                buf.len() as u32,
                &mut read,
            )
            .map_err(|e| format!("Failed reading update manifest: {e}"))?;
        }
        if read == 0 {
            break;
        }
        if data.len() + read as usize > MAX_MANIFEST_BYTES {
            return Err("Update manifest exceeds size limit.".to_string());
        }
        data.extend_from_slice(&buf[..read as usize]);
    }
    Ok(data)
}

pub fn check_for_update(current_version: &str) -> Result<UpdateCheckResult, String> {
    let bytes = fetch_manifest_bytes()?;
    let manifest: ReleaseManifest =
        serde_json::from_slice(&bytes).map_err(|e| format!("Invalid update manifest: {e}"))?;
    let entry = manifest.platforms.get("windows-x86_64");
    let update_available = is_newer_version(&manifest.version, current_version) && entry.is_some();
    Ok(UpdateCheckResult {
        current_version: current_version.to_string(),
        latest_version: manifest.version,
        update_available,
        download_url: entry.map(|e| e.url.clone()),
        sha256: entry.map(|e| e.sha256.to_ascii_lowercase()),
        size: entry.map(|e| e.size).unwrap_or(0),
        notes: manifest.notes.unwrap_or_default(),
        published_at: manifest.published_at.unwrap_or_default(),
    })
}

fn updates_dir() -> Result<PathBuf, String> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("Nexus").join("updates");
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create updates dir: {e}"))?;
    Ok(dir)
}

fn escape_cmd_path(path: &str) -> Result<String, String> {
    if path.contains('"') || path.contains('\r') || path.contains('\n') {
        return Err("Executable path contains unsupported characters for self-update.".to_string());
    }
    Ok(path.replace('%', "%%"))
}

pub fn download_and_install(
    app: &AppHandle,
    url: &str,
    expected_sha256: &str,
    expected_size: u64,
) -> Result<(), String> {
    let clean_hash = expected_sha256.trim().to_ascii_lowercase();
    if !is_valid_sha256_hex(&clean_hash) {
        return Err("Invalid SHA-256 digest in update manifest.".to_string());
    }
    parse_https_url(url)?;

    let current_exe = std::env::current_exe()
        .map_err(|e| format!("Could not locate running executable: {e}"))?;
    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| "Invalid executable directory.".to_string())?;

    // Fail fast if installed in a read-only folder (e.g. Program Files without elevation).
    let probe_path = exe_dir.join(".nexus-update-probe");
    if File::create(&probe_path).is_err() {
        return Err(
            "Nexus is in a protected folder. Move Nexus to a writable folder or download the latest release manually."
                .to_string(),
        );
    }
    let _ = fs::remove_file(&probe_path);

    let dir = updates_dir()?;
    let staged_exe = dir.join("nexus-client-update.exe");
    let _ = fs::remove_file(&staged_exe);

    let _ = app.emit(
        "nexus-update-progress",
        UpdateProgressEvent {
            stage: "downloading",
            downloaded_bytes: 0,
            total_bytes: expected_size,
            percent: 0,
        },
    );

    let (_session, _connect, request, header_len) = open_get_stream(url)?;
    let total_bytes = if header_len > 0 { header_len } else { expected_size };
    if total_bytes > MAX_UPDATE_BYTES {
        return Err("Update package exceeds allowed size limit.".to_string());
    }

    let mut file =
        File::create(&staged_exe).map_err(|e| format!("Failed creating staged update: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 32 * 1024];
    let mut downloaded: u64 = 0;
    let mut last_pct: u8 = 255;

    loop {
        let mut read: u32 = 0;
        unsafe {
            WinHttpReadData(
                request.0,
                buf.as_mut_ptr() as *mut c_void,
                buf.len() as u32,
                &mut read,
            )
            .map_err(|e| {
                let _ = fs::remove_file(&staged_exe);
                format!("Download interrupted: {e}")
            })?;
        }
        if read == 0 {
            break;
        }
        downloaded += read as u64;
        if downloaded > MAX_UPDATE_BYTES {
            let _ = fs::remove_file(&staged_exe);
            return Err("Downloaded update exceeded allowed size limit.".to_string());
        }
        let slice = &buf[..read as usize];
        hasher.update(slice);
        file.write_all(slice).map_err(|e| {
            let _ = fs::remove_file(&staged_exe);
            format!("Failed writing update file: {e}")
        })?;

        let pct = if total_bytes > 0 {
            ((downloaded.saturating_mul(100)) / total_bytes).min(100) as u8
        } else {
            0
        };
        if pct != last_pct {
            last_pct = pct;
            let _ = app.emit(
                "nexus-update-progress",
                UpdateProgressEvent {
                    stage: "downloading",
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: pct,
                },
            );
        }
    }
    file.flush()
        .map_err(|e| format!("Failed flushing update file: {e}"))?;
    drop(file);

    let _ = app.emit(
        "nexus-update-progress",
        UpdateProgressEvent {
            stage: "verifying",
            downloaded_bytes: downloaded,
            total_bytes: total_bytes.max(downloaded),
            percent: 100,
        },
    );

    if downloaded < MIN_EXE_BYTES {
        let _ = fs::remove_file(&staged_exe);
        return Err("Downloaded file is unexpectedly small — update aborted.".to_string());
    }

    // Verify Windows PE signature ("MZ").
    let first_bytes = fs::read(&staged_exe)
        .map_err(|e| format!("Failed reading staged update: {e}"))?;
    if first_bytes.len() < 2 || first_bytes[0] != b'M' || first_bytes[1] != b'Z' {
        let _ = fs::remove_file(&staged_exe);
        return Err("Downloaded file is not a valid Windows executable.".to_string());
    }

    let digest = hasher.finalize();
    let mut actual_hash = String::with_capacity(64);
    for b in digest {
        actual_hash.push_str(&format!("{b:02x}"));
    }
    if actual_hash != clean_hash {
        let _ = fs::remove_file(&staged_exe);
        return Err("SHA-256 verification failed — update file discarded.".to_string());
    }

    let _ = app.emit(
        "nexus-update-progress",
        UpdateProgressEvent {
            stage: "restarting",
            downloaded_bytes: downloaded,
            total_bytes: downloaded,
            percent: 100,
        },
    );

    let pid = std::process::id();
    let src_escaped = escape_cmd_path(&staged_exe.to_string_lossy())?;
    let dst_escaped = escape_cmd_path(&current_exe.to_string_lossy())?;
    let script_path = dir.join("apply-update.cmd");

    let script = format!(
        "@echo off\r\n\
         setlocal\r\n\
         set \"SRC={src}\"\r\n\
         set \"DST={dst}\"\r\n\
         set /a TRIES=0\r\n\
         :waitpid\r\n\
         tasklist /FI \"PID eq {pid}\" 2>NUL | find \"{pid}\" >NUL\r\n\
         if \"%ERRORLEVEL%\"==\"0\" (\r\n\
           set /a TRIES+=1\r\n\
           if %TRIES% GEQ 40 goto copyfile\r\n\
           ping 127.0.0.1 -n 1 -w 250 >NUL\r\n\
           goto waitpid\r\n\
         )\r\n\
         :copyfile\r\n\
         set /a CTRIES=0\r\n\
         :copyloop\r\n\
         copy /Y \"%SRC%\" \"%DST%\" >NUL 2>NUL\r\n\
         if errorlevel 1 (\r\n\
           set /a CTRIES+=1\r\n\
           if %CTRIES% GEQ 12 goto launch\r\n\
           ping 127.0.0.1 -n 1 -w 400 >NUL\r\n\
           goto copyloop\r\n\
         )\r\n\
         :launch\r\n\
         del /Q \"%SRC%\" >NUL 2>NUL\r\n\
         start \"\" \"%DST%\"\r\n\
         del /Q \"%~f0\" >NUL 2>NUL\r\n",
        src = src_escaped,
        dst = dst_escaped,
        pid = pid,
    );

    fs::write(&script_path, script)
        .map_err(|e| format!("Failed creating update launcher: {e}"))?;

    Command::new("cmd.exe")
        .args(["/C", &script_path.to_string_lossy()])
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .spawn()
        .map_err(|e| format!("Failed starting updater helper: {e}"))?;

    app.exit(0);
    Ok(())
}
