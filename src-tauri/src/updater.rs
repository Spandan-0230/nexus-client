use std::ffi::c_void;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use windows::core::PCWSTR;
use windows::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryHeaders,
    WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetOption,
    WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_REFRESH,
    WINHTTP_FLAG_SECURE, WINHTTP_OPTION_REDIRECT_POLICY, WINHTTP_OPTION_REDIRECT_POLICY_NEVER,
    WINHTTP_QUERY_CONTENT_LENGTH, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_LOCATION,
    WINHTTP_QUERY_STATUS_CODE,
};

pub const MANIFEST_URL: &str =
    "https://github.com/Spandan-0230/nexus-client/releases/latest/download/latest.json";

const EXPECTED_REPO_DOWNLOAD_PREFIX: &str = "/Spandan-0230/nexus-client/releases/download/";
const ALLOWED_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct UpdateGuard;
impl Drop for UpdateGuard {
    fn drop(&mut self) {
        UPDATE_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}
const MAX_REDIRECTS: usize = 5;
const MAX_MANIFEST_BYTES: usize = 256 * 1024;
const MAX_UPDATE_BYTES: u64 = 100 * 1024 * 1024;
const MIN_EXE_BYTES: u64 = 200 * 1024;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DOWNLOAD_WALL_TIMEOUT: Duration = Duration::from_secs(600);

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

fn system32_exe(name: &str) -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join("System32").join(name)
}

fn parse_https_url(url: &str) -> Result<(String, u16, String), String> {
    let trimmed = url.trim();
    if !trimmed.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://")) {
        return Err("Update URL must use HTTPS.".to_string());
    }
    let rest = &trimmed[8..];
    if rest.contains('@') || rest.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Invalid characters in update URL.".to_string());
    }
    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let path_only = path_and_query.split_once('?').map(|(p, _)| p).unwrap_or(path_and_query);
    let lower_path_only = path_only.to_ascii_lowercase();
    if path_only.contains("..")
        || path_only.contains('\\')
        || lower_path_only.contains("%2e")
        || lower_path_only.contains("%5c")
    {
        return Err("Invalid path in update URL.".to_string());
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => {
            let parsed = p.parse::<u16>().map_err(|_| "Invalid port in update URL.".to_string())?;
            if parsed != 443 {
                return Err("Update URL must use HTTPS port 443.".to_string());
            }
            (h.to_ascii_lowercase(), parsed)
        }
        None => (authority.to_ascii_lowercase(), 443),
    };
    if !ALLOWED_HOSTS.contains(&host.as_str()) {
        eprintln!("[NexusUpdater] Blocked untrusted update host: {host}");
        return Err("Update source could not be verified.".to_string());
    }
    if host == "github.com" {
        let ok_manifest = lower_path_only == "/spandan-0230/nexus-client/releases/latest/download/latest.json";
        let ok_download = path_only.starts_with(EXPECTED_REPO_DOWNLOAD_PREFIX);
        if !ok_manifest && !ok_download {
            eprintln!("[NexusUpdater] Blocked unexpected GitHub path: {path_and_query}");
            return Err("Update source could not be verified.".to_string());
        }
    }
    Ok((host, port, path_and_query.to_string()))
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_semver_parts(v: &str) -> Option<(Vec<u64>, Vec<String>)> {
    let without_meta = v
        .trim()
        .trim_start_matches(['v', 'V'])
        .split('+')
        .next()
        .unwrap_or("");
    if without_meta.is_empty() {
        return None;
    }
    let (core_str, pre_str) = match without_meta.split_once('-') {
        Some((c, p)) => (c, p),
        None => (without_meta, ""),
    };
    let mut core = Vec::new();
    for part in core_str.split('.') {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        core.push(part.parse::<u64>().ok()?);
    }
    if core.is_empty() {
        return None;
    }
    let pre = if pre_str.is_empty() {
        Vec::new()
    } else {
        pre_str
            .split('.')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect()
    };
    Some((core, pre))
}

fn is_newer_version(remote: &str, current: &str) -> bool {
    let (Some((a_core, a_pre)), Some((b_core, b_pre))) =
        (parse_semver_parts(remote), parse_semver_parts(current))
    else {
        return false;
    };
    let len = a_core.len().max(b_core.len());
    for i in 0..len {
        let av = *a_core.get(i).unwrap_or(&0);
        let bv = *b_core.get(i).unwrap_or(&0);
        if av != bv {
            return av > bv;
        }
    }
    if a_pre.is_empty() && b_pre.is_empty() {
        return false;
    }
    if a_pre.is_empty() {
        return true;
    }
    if b_pre.is_empty() {
        return false;
    }
    let pre_len = a_pre.len().min(b_pre.len());
    for i in 0..pre_len {
        let ap = &a_pre[i];
        let bp = &b_pre[i];
        if ap == bp {
            continue;
        }
        return match (ap.parse::<u64>(), bp.parse::<u64>()) {
            (Ok(an), Ok(bn)) => an > bn,
            (Ok(_), Err(_)) => false,
            (Err(_), Ok(_)) => true,
            (Err(_), Err(_)) => ap > bp,
        };
    }
    a_pre.len() > b_pre.len()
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
        .map_err(|e| {
            eprintln!("[NexusUpdater] WinHttpQueryHeaders status failed: {e}");
            "Could not reach the update server. Please try again.".to_string()
        })?;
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
        .map_err(|e| {
            eprintln!("[NexusUpdater] Missing redirect Location header: {e}");
            "Update server returned an invalid redirect.".to_string()
        })?;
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
        eprintln!("[NexusUpdater] WinHttpOpen returned null");
        return Err("Could not connect to the update server. Please try again.".to_string());
    }
    let session = WinHttpHandle(session_ptr);
    unsafe {
        let _ = WinHttpSetTimeouts(session.0, 10_000, 10_000, 15_000, 30_000);
    }

    let mut current_url = initial_url.to_string();
    for _ in 0..=MAX_REDIRECTS {
        let (host, port, path) = parse_https_url(&current_url)?;
        let host_w = to_wide_null(&host);
        let path_w = to_wide_null(&path);
        let verb_w = to_wide_null("GET");

        let connect_ptr = unsafe { WinHttpConnect(session.0, PCWSTR(host_w.as_ptr()), port, 0) };
        if connect_ptr.is_null() {
            eprintln!("[NexusUpdater] WinHttpConnect failed for {host}");
            return Err("Could not connect to the update server. Please try again.".to_string());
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
            eprintln!("[NexusUpdater] WinHttpOpenRequest returned null");
            return Err("Could not connect to the update server. Please try again.".to_string());
        }
        let request = WinHttpHandle(req_ptr);

        // Disable automatic redirects so every hop is re-validated against ALLOWED_HOSTS + HTTPS.
        let policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER.to_ne_bytes();
        unsafe {
            WinHttpSetOption(Some(request.0), WINHTTP_OPTION_REDIRECT_POLICY, Some(&policy)).map_err(
                |e| {
                    eprintln!("[NexusUpdater] Failed to disable WinHTTP redirects: {e}");
                    "Could not establish a verified update connection.".to_string()
                },
            )?;
        }

        let headers = to_wide_null("Cache-Control: no-cache\r\n");
        let headers_slice = &headers[..headers.len() - 1];
        unsafe {
            WinHttpSendRequest(request.0, Some(headers_slice), None, 0, 0, 0).map_err(|e| {
                eprintln!("[NexusUpdater] WinHttpSendRequest failed: {e}");
                "Could not reach the update server. Check your internet connection and try again."
                    .to_string()
            })?;
            WinHttpReceiveResponse(request.0, std::ptr::null_mut()).map_err(|e| {
                eprintln!("[NexusUpdater] WinHttpReceiveResponse failed: {e}");
                "No response from the update server. Please try again.".to_string()
            })?;
        }

        let status = query_status_code(request.0)?;
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let next_loc = query_location_header(request.0)?;
            if next_loc.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://")) {
                current_url = next_loc;
                continue;
            }
            if next_loc.starts_with('/') && !next_loc.starts_with("//") {
                current_url = format!("https://{host}{next_loc}");
                continue;
            }
            return Err("Blocked invalid or insecure redirect during update.".to_string());
        }

        if status == 404 {
            return Err("No published release found yet.".to_string());
        }
        if status < 200 || status >= 300 {
            eprintln!("[NexusUpdater] Update server returned HTTP {status}");
            return Err(
                "Update server is temporarily unavailable. Please try again later.".to_string(),
            );
        }

        let content_len = query_content_length(request.0);
        return Ok((session, connect, request, content_len));
    }

    Err("Too many redirects while checking for updates.".to_string())
}

fn fetch_manifest_bytes() -> Result<Vec<u8>, String> {
    let (_session, _connect, request, content_len) = open_get_stream(MANIFEST_URL)?;
    if content_len > MAX_MANIFEST_BYTES as u64 {
        return Err("Update information exceeded allowed size.".to_string());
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
            .map_err(|e| {
                eprintln!("[NexusUpdater] Failed reading update manifest: {e}");
                "Could not download update details. Please try again.".to_string()
            })?;
        }
        if read == 0 {
            break;
        }
        if data.len() + read as usize > MAX_MANIFEST_BYTES {
            return Err("Update information exceeded allowed size.".to_string());
        }
        data.extend_from_slice(&buf[..read as usize]);
    }
    Ok(data)
}

pub fn check_for_update(current_version: &str) -> Result<UpdateCheckResult, String> {
    let bytes = fetch_manifest_bytes()?;
    let manifest: ReleaseManifest = serde_json::from_slice(&bytes).map_err(|e| {
        eprintln!("[NexusUpdater] Invalid update manifest JSON: {e}");
        "Update details could not be read. Please try again later.".to_string()
    })?;
    let clean_ver = manifest.version.trim().trim_start_matches(['v', 'V']);
    let expected_asset_url = format!(
        "https://github.com/Spandan-0230/nexus-client/releases/download/v{clean_ver}/nexus-client.exe"
    );
    let entry = manifest.platforms.get("windows-x86_64");
    let valid_entry = entry.filter(|e| {
        is_valid_sha256_hex(e.sha256.trim())
            && e.url.trim() == expected_asset_url
            && parse_https_url(&e.url).is_ok()
    });
    let update_available =
        is_newer_version(&manifest.version, current_version) && valid_entry.is_some();
    Ok(UpdateCheckResult {
        current_version: current_version.to_string(),
        latest_version: manifest.version,
        update_available,
        download_url: valid_entry.map(|e| e.url.clone()),
        sha256: valid_entry.map(|e| e.sha256.to_ascii_lowercase()),
        size: valid_entry.map(|e| e.size).unwrap_or(0),
        notes: manifest.notes.unwrap_or_default(),
        published_at: manifest.published_at.unwrap_or_default(),
    })
}

fn updates_dir() -> Result<PathBuf, String> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| "Could not locate local app data folder for updates.".to_string())?;
    let dir = base.join("Nexus").join("updates");
    fs::create_dir_all(&dir).map_err(|e| {
        eprintln!("[NexusUpdater] Failed to create updates dir: {e}");
        "Could not prepare update folder. Please try again.".to_string()
    })?;
    Ok(dir)
}

pub fn take_last_update_failure() -> bool {
    let Ok(dir) = updates_dir() else {
        return false;
    };
    let flag = dir.join("update-failed.flag");
    if flag.exists() {
        let _ = fs::remove_file(&flag);
        return true;
    }
    false
}

fn escape_cmd_path(path: &str) -> Result<String, String> {
    if path.contains('"')
        || path.contains('\r')
        || path.contains('\n')
        || path.contains('%')
        || path.contains('!')
        || path.contains('&')
        || path.contains('|')
        || path.contains('^')
        || path.contains('(')
        || path.contains(')')
        || path.contains('<')
        || path.contains('>')
    {
        return Err(
            "Nexus cannot update automatically from this folder. Please download the latest version manually."
                .to_string(),
        );
    }
    Ok(path.to_string())
}

pub fn download_and_install(
    app: &AppHandle,
    _caller_url: &str,
    _caller_sha256: &str,
    _caller_size: u64,
) -> Result<(), String> {
    if UPDATE_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("An update is already downloading.".to_string());
    }
    let _guard = UpdateGuard;

    // Never trust caller-supplied URL/SHA-256 — re-fetch the pinned latest.json manifest natively.
    let current_ver = env!("CARGO_PKG_VERSION");
    let manifest = check_for_update(current_ver)?;
    if !manifest.update_available {
        return Err("You are already on the latest version.".to_string());
    }
    let url = manifest
        .download_url
        .ok_or_else(|| "Update download link is unavailable.".to_string())?;
    let clean_hash = manifest
        .sha256
        .ok_or_else(|| "Update verification hash is unavailable.".to_string())?
        .trim()
        .to_ascii_lowercase();
    let expected_size = manifest.size;

    if !is_valid_sha256_hex(&clean_hash) {
        return Err("Update information could not be verified.".to_string());
    }
    parse_https_url(&url)?;

    let current_exe = std::env::current_exe().map_err(|e| {
        eprintln!("[NexusUpdater] Could not locate running executable: {e}");
        "Could not locate the Nexus app. Please download the latest version manually.".to_string()
    })?;
    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| "Could not locate the Nexus app folder.".to_string())?;

    // Fail fast if installed in a read-only folder (e.g. Program Files without elevation).
    let probe_path = exe_dir.join(format!(".nexus-update-probe-{}", std::process::id()));
    let _ = fs::remove_file(&probe_path);
    if File::options()
        .write(true)
        .create_new(true)
        .open(&probe_path)
        .is_err()
    {
        return Err(
            "Nexus is in a protected folder. Move Nexus to a writable folder or download the latest release manually."
                .to_string(),
        );
    }
    let _ = fs::remove_file(&probe_path);

    let dir = updates_dir()?;
    // Best-effort cleanup of stale update artifacts older than 1 hour.
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if (name.starts_with("nexus-client-update-") && name.ends_with(".exe"))
                || (name.starts_with("apply-update-") && name.ends_with(".cmd"))
            {
                if entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .is_ok_and(|t| t.elapsed().is_ok_and(|d| d.as_secs() > 3600))
                {
                    let _ = fs::remove_file(&p);
                }
            }
        }
    }
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let staged_exe = dir.join(format!("nexus-client-update-{nonce}.exe"));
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

    let (_session, _connect, request, header_len) = open_get_stream(&url)?;
    let total_bytes = if header_len > 0 { header_len } else { expected_size };
    if total_bytes > MAX_UPDATE_BYTES {
        return Err("Update package exceeds allowed size limit.".to_string());
    }

    let mut file = File::options()
        .write(true)
        .create_new(true)
        .open(&staged_exe)
        .map_err(|e| {
            eprintln!("[NexusUpdater] Failed creating staged update: {e}");
            "Could not prepare update file. Please try again.".to_string()
        })?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 32 * 1024];
    let mut downloaded: u64 = 0;
    let mut last_pct: u8 = 255;
    let download_deadline = Instant::now() + DOWNLOAD_WALL_TIMEOUT;

    loop {
        if Instant::now() >= download_deadline {
            drop(file);
            let _ = fs::remove_file(&staged_exe);
            return Err("Update download timed out. Please try again.".to_string());
        }
        let mut read: u32 = 0;
        let read_res = unsafe {
            WinHttpReadData(
                request.0,
                buf.as_mut_ptr() as *mut c_void,
                buf.len() as u32,
                &mut read,
            )
        };
        if let Err(e) = read_res {
            drop(file);
            let _ = fs::remove_file(&staged_exe);
            eprintln!("[NexusUpdater] Download interrupted: {e}");
            return Err("Update download was interrupted. Please try again.".to_string());
        }
        if read == 0 {
            break;
        }
        downloaded += read as u64;
        if downloaded > MAX_UPDATE_BYTES {
            drop(file);
            let _ = fs::remove_file(&staged_exe);
            return Err("Downloaded update exceeded allowed size limit.".to_string());
        }
        let slice = &buf[..read as usize];
        hasher.update(slice);
        if let Err(e) = file.write_all(slice) {
            drop(file);
            let _ = fs::remove_file(&staged_exe);
            eprintln!("[NexusUpdater] Failed writing update file: {e}");
            return Err(
                "Could not save the update file. Check available disk space and try again."
                    .to_string(),
            );
        }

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
    if let Err(e) = file.flush() {
        drop(file);
        let _ = fs::remove_file(&staged_exe);
        eprintln!("[NexusUpdater] Failed flushing update file: {e}");
        return Err("Could not finish saving the update file. Please try again.".to_string());
    }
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

    if downloaded < MIN_EXE_BYTES || (expected_size > 0 && downloaded != expected_size) {
        let _ = fs::remove_file(&staged_exe);
        return Err("Downloaded update is incomplete. Please try again.".to_string());
    }

    // Verify Windows PE signature ("MZ") without loading the entire binary into RAM.
    let mut magic = [0u8; 2];
    File::open(&staged_exe)
        .and_then(|mut f| f.read_exact(&mut magic))
        .map_err(|e| {
            let _ = fs::remove_file(&staged_exe);
            eprintln!("[NexusUpdater] Failed reading staged update header: {e}");
            "Could not verify downloaded update. Please try again.".to_string()
        })?;
    if magic != *b"MZ" {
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
        return Err("Update verification failed — download discarded for safety.".to_string());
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
    let esc_or_clean = |p: &str| -> Result<String, String> {
        escape_cmd_path(p).map_err(|e| {
            let _ = fs::remove_file(&staged_exe);
            e
        })
    };
    let src_escaped = esc_or_clean(&staged_exe.to_string_lossy())?;
    let dst_escaped = esc_or_clean(&current_exe.to_string_lossy())?;
    let fail_flag_escaped = esc_or_clean(&dir.join("update-failed.flag").to_string_lossy())?;
    let script_path = dir.join(format!("apply-update-{nonce}.cmd"));
    let script_arg = esc_or_clean(&script_path.to_string_lossy())?;

    let tasklist_cmd = esc_or_clean(&system32_exe("tasklist.exe").to_string_lossy())?;
    let findstr_cmd = esc_or_clean(&system32_exe("findstr.exe").to_string_lossy())?;
    let ping_cmd = esc_or_clean(&system32_exe("ping.exe").to_string_lossy())?;
    let cmd_exe = system32_exe("cmd.exe");

    let script = format!(
        "@echo off\r\n\
         chcp 65001 >NUL\r\n\
         setlocal DisableDelayedExpansion\r\n\
         set \"SRC={src}\"\r\n\
         set \"DST={dst}\"\r\n\
         set \"NEW={dst}.new\"\r\n\
         set \"BAK={dst}.bak\"\r\n\
         set \"FAIL={fail}\"\r\n\
         set /a TRIES=0\r\n\
         :waitpid\r\n\
         \"{tasklist}\" /FI \"PID eq {pid}\" /FO CSV /NH 2>NUL | \"{findstr}\" /R /C:\",[^0-9]{pid}[^0-9],\" >NUL\r\n\
         if \"%ERRORLEVEL%\"==\"0\" (\r\n\
           set /a TRIES+=1\r\n\
           if %TRIES% GEQ 19 goto copyfile\r\n\
           \"{ping}\" 127.0.0.1 -n 2 >NUL\r\n\
           goto waitpid\r\n\
         )\r\n\
         :copyfile\r\n\
         set /a CTRIES=0\r\n\
         :copyloop\r\n\
         copy /Y \"%SRC%\" \"%NEW%\" >NUL 2>NUL\r\n\
         if errorlevel 1 (\r\n\
           set /a CTRIES+=1\r\n\
           if %CTRIES% GEQ 11 goto copyfailed\r\n\
           \"{ping}\" 127.0.0.1 -n 2 >NUL\r\n\
           goto copyloop\r\n\
         )\r\n\
         set /a MTRIES=0\r\n\
         :moveloop\r\n\
         del /Q \"%BAK%\" >NUL 2>NUL\r\n\
         move /Y \"%DST%\" \"%BAK%\" >NUL 2>NUL\r\n\
         if errorlevel 1 (\r\n\
           set /a MTRIES+=1\r\n\
           if %MTRIES% GEQ 11 goto copyfailed\r\n\
           \"{ping}\" 127.0.0.1 -n 2 >NUL\r\n\
           goto moveloop\r\n\
         )\r\n\
         set /a RTRIES=0\r\n\
         :swaploop\r\n\
         move /Y \"%NEW%\" \"%DST%\" >NUL 2>NUL\r\n\
         if errorlevel 1 (\r\n\
           set /a RTRIES+=1\r\n\
           if %RTRIES% GEQ 6 goto rollback\r\n\
           \"{ping}\" 127.0.0.1 -n 2 >NUL\r\n\
           goto swaploop\r\n\
         )\r\n\
         del /Q \"%BAK%\" >NUL 2>NUL\r\n\
         del /Q \"%SRC%\" >NUL 2>NUL\r\n\
         goto launch\r\n\
         :rollback\r\n\
         set /a BTRIES=0\r\n\
         :rollbackloop\r\n\
         move /Y \"%BAK%\" \"%DST%\" >NUL 2>NUL\r\n\
         if errorlevel 1 (\r\n\
           set /a BTRIES+=1\r\n\
           if %BTRIES% GEQ 11 goto copyfailed\r\n\
           \"{ping}\" 127.0.0.1 -n 2 >NUL\r\n\
           goto rollbackloop\r\n\
         )\r\n\
         goto copyfailed\r\n\
         :launch\r\n\
         start \"\" \"%DST%\"\r\n\
         del /Q \"%~f0\" >NUL 2>NUL\r\n\
         exit /b 0\r\n\
         :copyfailed\r\n\
         echo failed>\"%FAIL%\"\r\n\
         del /Q \"%NEW%\" >NUL 2>NUL\r\n\
         del /Q \"%SRC%\" >NUL 2>NUL\r\n\
         if exist \"%DST%\" start \"\" \"%DST%\"\r\n\
         del /Q \"%~f0\" >NUL 2>NUL\r\n",
        src = src_escaped,
        dst = dst_escaped,
        fail = fail_flag_escaped,
        tasklist = tasklist_cmd,
        findstr = findstr_cmd,
        ping = ping_cmd,
        pid = pid,
    );

    fs::write(&script_path, script).map_err(|e| {
        let _ = fs::remove_file(&staged_exe);
        eprintln!("[NexusUpdater] Failed creating update launcher: {e}");
        "Could not start the updater. Please try again.".to_string()
    })?;

    Command::new(&cmd_exe)
        .args(["/D", "/C", &script_arg])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| {
            let _ = fs::remove_file(&staged_exe);
            let _ = fs::remove_file(&script_path);
            eprintln!("[NexusUpdater] Failed starting updater helper: {e}");
            "Could not start the updater. Please try again.".to_string()
        })?;

    let _ = app.emit("nexus-app-closing", ());
    std::thread::sleep(std::time::Duration::from_millis(350));
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_rejects_malformed_and_orders_correctly() {
        assert!(is_newer_version("0.2.9", "0.2.8"));
        assert!(!is_newer_version("0.2.8", "0.2.8"));
        assert!(!is_newer_version("0.2.7", "0.2.8"));
        assert!(!is_newer_version("1.abc.0", "0.2.8"));
        assert!(is_newer_version("1.0.0", "1.0.0-beta.1"));
        assert!(!is_newer_version("1.0.0-beta.1", "1.0.0"));
    }

    #[test]
    fn escape_cmd_path_blocks_delayed_expansion_and_metachars() {
        assert!(escape_cmd_path(r"C:\Users\Alice\nexus-client.exe").is_ok());
        assert!(escape_cmd_path(r"C:\Users\Ali!ce\nexus.exe").is_err());
        assert!(escape_cmd_path(r"C:\Users\A(1)\nexus.exe").is_err());
        assert!(escape_cmd_path(r"C:\Users\A%B\nexus.exe").is_err());
        assert!(escape_cmd_path(r"C:\Users\A&B\nexus.exe").is_err());
    }
}
