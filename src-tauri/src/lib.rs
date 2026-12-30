use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
#[cfg(not(any(target_os = "windows", target_os = "android")))]
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "windows")]
mod downloads;
#[cfg(target_os = "windows")]
mod updater;
#[cfg(target_os = "windows")]
mod win_notifications;

struct OAuthSessionState {
    session_seq: Arc<AtomicU64>,
}

struct DesktopClosePrefs {
    minimize_to_tray: AtomicBool,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    file_lock: std::sync::Mutex<()>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn load_close_pref(app: &AppHandle) -> bool {
    if let Ok(dir) = app.path().app_config_dir() {
        let path = dir.join("close_behavior.txt");
        if let Ok(raw) = std::fs::read_to_string(path) {
            return raw.trim() != "exit";
        }
    }
    true
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn save_close_pref(app: &AppHandle, minimize_to_tray: bool) {
    if let Ok(dir) = app.path().app_config_dir() {
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("close_behavior.txt");
        let tmp = dir.join(format!("close_behavior.{}.tmp", std::process::id()));
        if std::fs::write(&tmp, if minimize_to_tray { "tray" } else { "exit" }).is_ok() {
            if std::fs::rename(&tmp, &path).is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
        } else {
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

#[tauri::command]
fn get_minimize_to_tray(state: State<'_, DesktopClosePrefs>) -> bool {
    state.minimize_to_tray.load(Ordering::Relaxed)
}

#[tauri::command]
fn set_minimize_to_tray(
    _app: AppHandle,
    state: State<'_, DesktopClosePrefs>,
    enabled: bool,
) -> bool {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _guard = state.file_lock.lock().unwrap_or_else(|e| e.into_inner());
        state.minimize_to_tray.store(enabled, Ordering::Relaxed);
        save_close_pref(&_app, enabled);
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        state.minimize_to_tray.store(enabled, Ordering::Relaxed);
    }
    enabled
}

#[cfg(target_os = "windows")]
mod startup_reg {
    use windows::core::w;
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW,
        RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ, REG_VALUE_TYPE,
    };

    const RUN_KEY: windows::core::PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
    const VALUE_NAME: windows::core::PCWSTR = w!("Nexus");

    pub fn is_enabled() -> bool {
        let Ok(current_exe) = std::env::current_exe() else {
            return false;
        };
        let expected_raw = current_exe.to_string_lossy().to_lowercase();
        let expected_quoted = format!("\"{expected_raw}\"");

        let mut hkey = HKEY::default();
        unsafe {
            if RegOpenKeyExW(HKEY_CURRENT_USER, RUN_KEY, Some(0), KEY_QUERY_VALUE, &mut hkey)
                != ERROR_SUCCESS
            {
                return false;
            }
            let mut val_type = REG_VALUE_TYPE::default();
            let mut byte_len: u32 = 0;
            let probe = RegQueryValueExW(
                hkey,
                VALUE_NAME,
                None,
                Some(&mut val_type),
                None,
                Some(&mut byte_len),
            );
            if probe != ERROR_SUCCESS || val_type != REG_SZ || byte_len == 0 || byte_len > 4096 {
                let _ = RegCloseKey(hkey);
                return false;
            }
            let mut buf = vec![0u8; byte_len as usize];
            let read_res = RegQueryValueExW(
                hkey,
                VALUE_NAME,
                None,
                Some(&mut val_type),
                Some(buf.as_mut_ptr()),
                Some(&mut byte_len),
            );
            let _ = RegCloseKey(hkey);
            if read_res != ERROR_SUCCESS {
                return false;
            }
            let u16_len = (byte_len as usize) / 2;
            let wide: Vec<u16> = buf[..u16_len * 2]
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            let stored = String::from_utf16_lossy(&wide)
                .trim_end_matches('\0')
                .trim()
                .to_lowercase();
            stored == expected_quoted || stored == expected_raw
        }
    }

    pub fn set_enabled(enabled: bool) -> Result<bool, String> {
        let mut hkey = HKEY::default();
        unsafe {
            if enabled {
                let exe = std::env::current_exe().map_err(|e| {
                    eprintln!("[Nexus] startup current_exe error: {e}");
                    "Could not locate Nexus executable.".to_string()
                })?;
                let quoted = format!("\"{}\"", exe.to_string_lossy());
                let wide: Vec<u16> = quoted.encode_utf16().chain(std::iter::once(0)).collect();
                let byte_len = wide.len() * std::mem::size_of::<u16>();
                let raw_bytes =
                    std::slice::from_raw_parts(wide.as_ptr() as *const u8, byte_len);

                let status = RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    RUN_KEY,
                    Some(0),
                    None,
                    REG_OPTION_NON_VOLATILE,
                    KEY_SET_VALUE,
                    None,
                    &mut hkey,
                    None,
                );
                if status != ERROR_SUCCESS {
                    return Err("Could not open Windows startup registry key.".to_string());
                }
                let set_status = RegSetValueExW(hkey, VALUE_NAME, Some(0), REG_SZ, Some(raw_bytes));
                let _ = RegCloseKey(hkey);
                if set_status != ERROR_SUCCESS {
                    return Err("Could not write Windows startup entry.".to_string());
                }
                Ok(true)
            } else {
                if RegOpenKeyExW(HKEY_CURRENT_USER, RUN_KEY, Some(0), KEY_SET_VALUE, &mut hkey)
                    != ERROR_SUCCESS
                {
                    return Ok(false);
                }
                let del_status = RegDeleteValueW(hkey, VALUE_NAME);
                let _ = RegCloseKey(hkey);
                if del_status != ERROR_SUCCESS && del_status != ERROR_FILE_NOT_FOUND {
                    eprintln!("[Nexus] RegDeleteValueW failed: {:?}", del_status);
                    return Err("Could not remove Windows startup entry.".to_string());
                }
                Ok(false)
            }
        }
    }
}

#[tauri::command]
fn get_launch_on_startup() -> bool {
    #[cfg(target_os = "windows")]
    {
        return startup_reg::is_enabled();
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

#[tauri::command]
fn set_launch_on_startup(#[allow(unused_variables)] enabled: bool) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        return startup_reg::set_enabled(enabled);
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Not supported on this platform.".to_string())
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleBrowserTokens {
    pub id_token: Option<String>,
    pub access_token: Option<String>,
    pub conflict_provider: Option<String>,
    pub link_email: Option<String>,
}

const CALLBACK_SUCCESS_HTML: &str = r##"<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>Nexus — Signed In</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      background: #000000;
      color: #f7f7f8;
      font-family: "Inter", "Segoe UI", system-ui, sans-serif;
      display: grid;
      place-items: center;
      text-align: center;
      padding: 24px;
    }
    .card {
      max-width: 380px;
      width: 100%;
      background: #0b0b0d;
      border: 1px solid rgba(255,255,255,0.14);
      border-radius: 26px 12px 26px 12px;
      padding: 28px 26px;
      box-sizing: border-box;
    }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0; font-size: 13.5px; color: #a0a0a5; line-height: 1.5; }
    .return-btn {
      display: none;
      margin-top: 18px;
      padding: 12px 18px;
      border-radius: 12px;
      background: #ffffff;
      color: #0a0a0a;
      font-size: 14px;
      font-weight: 700;
      text-decoration: none;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Signed in to Nexus</h1>
    <p>Authentication succeeded. You can close this tab and return to the Nexus app.</p>
    <a id="returnBtn" class="return-btn" href="nexus://auth/done">Return to Nexus</a>
  </div>
  <script>
    if (window.location.search) {
      try { history.replaceState(null, "", window.location.pathname); } catch (_) {}
    }
    if (/android/i.test(navigator.userAgent)) {
      document.getElementById("returnBtn").style.display = "inline-block";
      window.setTimeout(() => { window.location.href = "nexus://auth/done"; }, 250);
    } else {
      window.setTimeout(() => window.close(), 700);
    }
  </script>
</body>
</html>
"##;

const CALLBACK_CANCEL_HTML: &str = r##"<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>Nexus — Cancelled</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      background: #000000;
      color: #f7f7f8;
      font-family: "Inter", "Segoe UI", system-ui, sans-serif;
      display: grid;
      place-items: center;
      text-align: center;
      padding: 24px;
    }
    .card {
      max-width: 380px;
      width: 100%;
      background: #0b0b0d;
      border: 1px solid rgba(255,255,255,0.14);
      border-radius: 26px 12px 26px 12px;
      padding: 28px 26px;
      box-sizing: border-box;
    }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0; font-size: 13.5px; color: #a0a0a5; line-height: 1.5; }
    .return-btn {
      display: none;
      margin-top: 18px;
      padding: 12px 18px;
      border-radius: 12px;
      background: #ffffff;
      color: #0a0a0a;
      font-size: 14px;
      font-weight: 700;
      text-decoration: none;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sign-in cancelled</h1>
    <p>You can close this tab and return to the Nexus app.</p>
    <a id="returnBtn" class="return-btn" href="nexus://auth/done">Return to Nexus</a>
  </div>
  <script>
    if (window.location.search) {
      try { history.replaceState(null, "", window.location.pathname); } catch (_) {}
    }
    if (/android/i.test(navigator.userAgent)) {
      document.getElementById("returnBtn").style.display = "inline-block";
      window.setTimeout(() => { window.location.href = "nexus://auth/done"; }, 250);
    } else {
      window.setTimeout(() => window.close(), 400);
    }
  </script>
</body>
</html>
"##;

#[cfg(target_os = "android")]
fn open_system_browser(app: &AppHandle, url: &str, use_custom_tab: bool) -> Result<(), String> {
    if use_custom_tab {
        if app.emit("nexus-open-auth-url", url).is_ok() {
            return Ok(());
        }
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| {
            eprintln!("[Nexus] open_system_browser error: {e}");
            "Could not open your browser. Please try again.".to_string()
        })
}

#[cfg(target_os = "windows")]
fn open_system_browser(_app: &AppHandle, url: &str, _use_custom_tab: bool) -> Result<(), String> {
    if !url.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://"))
        || url.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("Refused to open invalid URL.".to_string());
    }
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }
    let to_wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let op = to_wide("open");
    let target = to_wide(url);
    let rc = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1, // SW_SHOWNORMAL
        )
    };
    if rc <= 32 {
        eprintln!("[Nexus] ShellExecuteW failed rc={rc}");
        return Err("Could not open your browser. Please try again.".to_string());
    }
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "android")))]
fn open_system_browser(_app: &AppHandle, url: &str, _use_custom_tab: bool) -> Result<(), String> {
    if !url.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://"))
        || url.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("Refused to open invalid URL.".to_string());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(url)
            .spawn()
            .map_err(|e| {
                eprintln!("[Nexus] open_system_browser error: {e}");
                "Could not open your browser. Please try again.".to_string()
            })?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|e| {
                eprintln!("[Nexus] open_system_browser error: {e}");
                "Could not open your browser. Please try again.".to_string()
            })?;
        return Ok(());
    }
}

fn percent_encode(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push('%');
                out.push(HEX[(byte >> 4) as usize] as char);
                out.push(HEX[(byte & 0x0F) as usize] as char);
            }
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                    if let Ok(val) = u8::from_str_radix(hex, 16) {
                        out.push(val);
                        i += 3;
                        continue;
                    }
                }
                out.push(b'%');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

const ALLOWED_AUTH_DOMAINS: &[&str] = &[
    "studio-9065238273-1cb46.firebaseapp.com",
    "studio-9065238273-1cb46.web.app",
];

fn fill_csprng(buf: &mut [u8]) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(
                h_algorithm: *mut core::ffi::c_void,
                pb_buffer: *mut u8,
                cb_buffer: u32,
                dw_flags: u32,
            ) -> i32;
        }
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        let len = u32::try_from(buf.len()).map_err(|_| "RNG buffer too large.".to_string())?;
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                buf.as_mut_ptr(),
                len,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            return Err("Could not start sign-in securely. Please try again.".to_string());
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut f = std::fs::File::open("/dev/urandom").map_err(|e| {
            eprintln!("[Nexus] csprng open error: {e}");
            "Could not start sign-in securely. Please try again.".to_string()
        })?;
        f.read_exact(buf).map_err(|e| {
            eprintln!("[Nexus] csprng read error: {e}");
            "Could not start sign-in securely. Please try again.".to_string()
        })
    }
}

fn generate_oauth_state() -> Result<String, String> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut bytes = [0u8; 32];
    fill_csprng(&mut bytes)?;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0F) as usize] as char);
    }
    Ok(out)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn parse_callback_query(path: &str) -> Result<(GoogleBrowserTokens, Option<String>), &'static str> {
    let mut id_token: Option<String> = None;
    let mut access_token: Option<String> = None;
    let mut conflict_provider: Option<String> = None;
    let mut link_email: Option<String> = None;
    let mut returned_state: Option<String> = None;
    if let Some((_, query)) = path.split_once('?') {
        for pair in query.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                let decoded = percent_decode(v);
                if !decoded.is_empty() {
                    match k {
                        "idToken" => {
                            if id_token.is_some() { return Err("Duplicate query param"); }
                            id_token = Some(decoded);
                        }
                        "accessToken" => {
                            if access_token.is_some() { return Err("Duplicate query param"); }
                            access_token = Some(decoded);
                        }
                        "conflictProvider" => {
                            if conflict_provider.is_some() { return Err("Duplicate query param"); }
                            conflict_provider = Some(decoded);
                        }
                        "linkEmail" => {
                            if link_email.is_some() { return Err("Duplicate query param"); }
                            link_email = Some(decoded);
                        }
                        "state" => {
                            if returned_state.is_some() { return Err("Duplicate query param"); }
                            returned_state = Some(decoded);
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    Ok((
        GoogleBrowserTokens {
            id_token,
            access_token,
            conflict_provider,
            link_email,
        },
        returned_state,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CallbackPostBody {
    id_token: Option<String>,
    access_token: Option<String>,
    conflict_provider: Option<String>,
    link_email: Option<String>,
    state: Option<String>,
}

struct ParsedHttpRequest {
    method: String,
    path: String,
    host: String,
    origin: String,
    body: String,
}

fn read_http_request(
    stream: &mut TcpStream,
    session_seq: &AtomicU64,
    my_seq: u64,
) -> Option<ParsedHttpRequest> {
    let mut buffer = [0u8; 8192];
    let mut total = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(2);
    let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));

    let mut header_end: Option<usize> = None;
    let mut content_length: usize = 0;

    loop {
        if Instant::now() >= deadline || session_seq.load(Ordering::SeqCst) != my_seq {
            return None;
        }
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                total.extend_from_slice(&buffer[..n]);
                if header_end.is_none() {
                    if let Some(pos) = total.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        let hdr_str = String::from_utf8_lossy(&total[..pos]);
                        for line in hdr_str.lines().skip(1) {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_length = v.trim().parse::<usize>().unwrap_or(0).min(32768);
                                }
                            }
                        }
                    }
                }
                if let Some(h_end) = header_end {
                    if total.len() >= h_end + content_length || total.len() > 65536 {
                        break;
                    }
                } else if total.len() > 32768 {
                    break;
                }
            }
            Err(ref e)
                if e.kind() == std::io::ErrorKind::TimedOut
                    || e.kind() == std::io::ErrorKind::WouldBlock =>
            {
                continue;
            }
            Err(_) => break,
        }
    }

    let h_end = header_end.unwrap_or(total.len());
    let hdr_bytes = if header_end.is_some() { &total[..h_end - 4] } else { &total[..] };
    let hdr_str = String::from_utf8_lossy(hdr_bytes);
    let mut lines = hdr_str.lines();
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let mut host = String::new();
    let mut origin = String::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("host") {
                host = v.trim().to_ascii_lowercase();
            } else if k.trim().eq_ignore_ascii_case("origin") {
                origin = v.trim().to_ascii_lowercase();
            }
        }
    }
    let body = if header_end.is_some() && total.len() >= h_end {
        let end = (h_end + content_length).min(total.len());
        String::from_utf8_lossy(&total[h_end..end]).into_owned()
    } else {
        String::new()
    };
    Some(ParsedHttpRequest {
        method,
        path,
        host,
        origin,
        body,
    })
}

fn send_http_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nContent-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn send_cors_json_response(
    stream: &mut TcpStream,
    status: &str,
    allow_origin: &str,
    body: &str,
) {
    let response = if status.starts_with("204") {
        format!(
            "HTTP/1.1 {status}\r\nAccess-Control-Allow-Origin: {allow_origin}\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nAccess-Control-Allow-Private-Network: true\r\nVary: Origin\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
        )
    } else {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json; charset=utf-8\r\nAccess-Control-Allow-Origin: {allow_origin}\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nAccess-Control-Allow-Private-Network: true\r\nVary: Origin\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    };
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

/// Cancels any active browser OAuth listener immediately.
#[tauri::command]
fn cancel_oauth_browser_auth(state: State<'_, OAuthSessionState>) {
    state.session_seq.fetch_add(1, Ordering::SeqCst);
}

/// Launches the live Firebase-hosted OAuth page (Google or GitHub) in the user's browser and awaits loopback callback.
#[tauri::command]
async fn start_oauth_browser_auth(
    app: AppHandle,
    state: State<'_, OAuthSessionState>,
    provider: String,
    api_key: String,
    auth_domain: String,
    use_custom_tab: Option<bool>,
) -> Result<GoogleBrowserTokens, String> {
    let provider_name = match provider.as_str() {
        "google" | "github" => provider,
        _ => return Err("Unsupported sign-in provider.".into()),
    };

    let clean_auth_domain = auth_domain.trim().to_ascii_lowercase();
    if !ALLOWED_AUTH_DOMAINS.contains(&clean_auth_domain.as_str()) {
        return Err("Sign-in is temporarily unavailable.".into());
    }

    let expected_state = generate_oauth_state()?;

    let session_seq = Arc::clone(&state.session_seq);
    let my_seq = session_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let app_handle = app.clone();
    let prefer_custom_tab = use_custom_tab.unwrap_or(false);

    let tokens = tauri::async_runtime::spawn_blocking(move || {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| {
            eprintln!("[Nexus] OAuth callback bind error: {e}");
            "Could not start browser sign-in. Please try again.".to_string()
        })?;
        listener.set_nonblocking(true).map_err(|e| {
            eprintln!("[Nexus] OAuth callback config error: {e}");
            "Could not start browser sign-in. Please try again.".to_string()
        })?;

        let port = listener
            .local_addr()
            .map_err(|e| {
                eprintln!("[Nexus] OAuth callback addr error: {e}");
                "Could not start browser sign-in. Please try again.".to_string()
            })?
            .port();

        let encoded_auth_domain = percent_encode(&clean_auth_domain);
        let encoded_provider = percent_encode(&provider_name);
        let encoded_state = percent_encode(&expected_state);
        let _ = &api_key;
        let expected_host = format!("127.0.0.1:{port}");
        let expected_origin = format!("https://{clean_auth_domain}");
        let live_url = format!(
            "https://{encoded_auth_domain}/google-auth.html?provider={encoded_provider}&port={port}&state={encoded_state}"
        );
        if session_seq.load(Ordering::SeqCst) != my_seq {
            return Err("Sign-in cancelled.".to_string());
        }
        open_system_browser(&app_handle, &live_url, prefer_custom_tab)?;

        let deadline = Instant::now() + Duration::from_secs(120);
        while Instant::now() < deadline {
            if session_seq.load(Ordering::SeqCst) != my_seq {
                return Err("Sign-in cancelled.".to_string());
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    // Accepted sockets inherit non-blocking mode on Winsock; restore blocking so SO_RCVTIMEO applies.
                    let _ = stream.set_nonblocking(false);
                    if let Some(req) = read_http_request(&mut stream, &session_seq, my_seq) {
                        if req.host != expected_host {
                            send_http_response(&mut stream, "403 Forbidden", "text/plain", "Invalid host");
                            continue;
                        }
                        let route_path = req.path.split_once('?').map(|(p, _)| p).unwrap_or(&req.path);
                        if req.method == "OPTIONS" && (route_path == "/callback" || route_path == "/cancel") {
                            if req.origin == expected_origin {
                                send_cors_json_response(&mut stream, "204 No Content", &expected_origin, "");
                            } else {
                                send_http_response(&mut stream, "403 Forbidden", "text/plain", "Forbidden");
                            }
                            continue;
                        }
                        if req.method == "POST" && route_path == "/callback" {
                            if req.origin != expected_origin {
                                send_http_response(&mut stream, "403 Forbidden", "text/plain", "Invalid origin");
                                continue;
                            }
                            let Ok(payload) = serde_json::from_str::<CallbackPostBody>(&req.body) else {
                                send_cors_json_response(&mut stream, "400 Bad Request", &expected_origin, r#"{"ok":false}"#);
                                continue;
                            };
                            let state_ok = payload
                                .state
                                .as_deref()
                                .is_some_and(|s| constant_time_eq(s.as_bytes(), expected_state.as_bytes()));
                            if !state_ok {
                                send_cors_json_response(&mut stream, "403 Forbidden", &expected_origin, r#"{"ok":false}"#);
                                continue;
                            }
                            let has_token = payload.id_token.as_deref().is_some_and(|s| !s.is_empty())
                                || payload.access_token.as_deref().is_some_and(|s| !s.is_empty());
                            if !has_token {
                                send_cors_json_response(&mut stream, "400 Bad Request", &expected_origin, r#"{"ok":false}"#);
                                continue;
                            }
                            send_cors_json_response(&mut stream, "200 OK", &expected_origin, r#"{"ok":true}"#);
                            return Ok(GoogleBrowserTokens {
                                id_token: payload.id_token.filter(|s| !s.is_empty()),
                                access_token: payload.access_token.filter(|s| !s.is_empty()),
                                conflict_provider: payload.conflict_provider.filter(|s| !s.is_empty()),
                                link_email: payload.link_email.filter(|s| !s.is_empty()),
                            });
                        }
                        if req.method == "POST" && route_path == "/cancel" {
                            if req.origin != expected_origin {
                                send_http_response(&mut stream, "403 Forbidden", "text/plain", "Invalid origin");
                                continue;
                            }
                            let Ok(payload) = serde_json::from_str::<CallbackPostBody>(&req.body) else {
                                send_cors_json_response(&mut stream, "400 Bad Request", &expected_origin, r#"{"ok":false}"#);
                                continue;
                            };
                            let state_ok = payload
                                .state
                                .as_deref()
                                .is_some_and(|s| constant_time_eq(s.as_bytes(), expected_state.as_bytes()));
                            if !state_ok {
                                send_cors_json_response(&mut stream, "403 Forbidden", &expected_origin, r#"{"ok":false}"#);
                                continue;
                            }
                            send_cors_json_response(&mut stream, "200 OK", &expected_origin, r#"{"ok":true}"#);
                            return Err("Sign-in was cancelled.".to_string());
                        }
                        if req.method == "GET" && route_path == "/callback" {
                            let Ok((tokens, returned_state)) = parse_callback_query(&req.path) else {
                                send_http_response(&mut stream, "400 Bad Request", "text/plain", "Invalid callback parameters");
                                continue;
                            };
                            let state_ok = returned_state
                                .as_deref()
                                .is_some_and(|s| constant_time_eq(s.as_bytes(), expected_state.as_bytes()));
                            if !state_ok {
                                send_http_response(&mut stream, "403 Forbidden", "text/plain", "Invalid OAuth state");
                                continue;
                            }
                            if tokens.id_token.is_none() && tokens.access_token.is_none() {
                                send_http_response(&mut stream, "400 Bad Request", "text/plain", "Missing authentication token");
                                continue;
                            }
                            send_http_response(&mut stream, "200 OK", "text/html", CALLBACK_SUCCESS_HTML);
                            return Ok(tokens);
                        } else if req.method == "GET" && route_path == "/cancel" {
                            let Ok((_, returned_state)) = parse_callback_query(&req.path) else {
                                send_http_response(&mut stream, "400 Bad Request", "text/plain", "Invalid callback parameters");
                                continue;
                            };
                            let state_ok = returned_state
                                .as_deref()
                                .is_some_and(|s| constant_time_eq(s.as_bytes(), expected_state.as_bytes()));
                            if !state_ok {
                                send_http_response(&mut stream, "403 Forbidden", "text/plain", "Invalid OAuth state");
                                continue;
                            }
                            send_http_response(&mut stream, "200 OK", "text/html", CALLBACK_CANCEL_HTML);
                            return Err("Sign-in was cancelled.".to_string());
                        } else {
                            send_http_response(&mut stream, "404 Not Found", "text/plain", "Not Found");
                        }
                    }
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(60));
                }
                Err(_) => return Err("Could not complete sign-in. Please try again.".to_string()),
            }
        }

        Err("Browser sign-in timed out. Please try again.".to_string())
    })
    .await
    .map_err(|_| "Sign-in could not be completed. Please try again.".to_string())??;

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_focus();
    }

    Ok(tokens)
}

/// Shows a real native OS notification bar / Windows Action Center toast on desktop.
/// On Windows, posts a structured WinRT Toast with Nexus AUMID (zero PowerShell),
/// category attribution ("Friends" / "Groups" / "System"), circular sender/group badge,
/// original send timestamp, and click-to-open conversation routing.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn send_desktop_notification(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] title: String,
    #[allow(unused_variables)] body: String,
    #[allow(unused_variables)] category: Option<String>,
    #[allow(unused_variables)] group_name: Option<String>,
    #[allow(unused_variables)] sender_name: Option<String>,
    #[allow(unused_variables)] target: Option<String>,
    #[allow(unused_variables)] sent_at_ms: Option<i64>,
    #[allow(unused_variables)] tag: Option<String>,
    #[allow(unused_variables)] badge_key: Option<String>,
    #[allow(unused_variables)] badge_png_base64: Option<String>,
    #[allow(unused_variables)] silent: Option<bool>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let payload = win_notifications::DesktopNotificationPayload {
            title,
            body,
            category,
            group_name,
            sender_name,
            target,
            sent_at_ms,
            tag,
            badge_key,
            badge_png_base64,
            silent,
        };
        tauri::async_runtime::spawn_blocking(move || {
            win_notifications::show_windows_toast(&app, payload)
        })
        .await
        .map_err(|_| "Could not display desktop notification.".to_string())??;
    }
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn setup_desktop_tray(app: &tauri::App) {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let Ok(show_item) = MenuItem::with_id(app, "show", "Open Nexus", true, None::<&str>) else {
        return;
    };
    let Ok(quit_item) = MenuItem::with_id(app, "quit", "Quit Nexus", true, None::<&str>) else {
        return;
    };
    let Ok(menu) = Menu::with_items(app, &[&show_item, &quit_item]) else {
        return;
    };

    let mut builder = TrayIconBuilder::with_id("nexus-tray")
        .menu(&menu)
        .tooltip("Nexus")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            "quit" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.emit("nexus-app-closing", ());
                }
                let app_handle = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(350));
                    app_handle.exit(0);
                });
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
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let _ = builder.build(app);
}

#[cfg(target_os = "windows")]
fn is_allowed_webview_origin(uri: &str) -> bool {
    const PROD_ORIGINS: &[&str] = &[
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
    ];
    if PROD_ORIGINS.iter().any(|&o| {
        uri == o
            || uri.strip_prefix(o).is_some_and(|rest| {
                rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#')
            })
    }) {
        return true;
    }
    cfg!(debug_assertions)
        && (uri == "http://localhost:1420"
            || uri.strip_prefix("http://localhost:1420").is_some_and(|rest| {
                rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#')
            }))
}

#[cfg(target_os = "windows")]
fn configure_desktop_webview(app: &tauri::App) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::{
        take_pwstr, NavigationStartingEventHandler, NewWindowRequestedEventHandler,
        PermissionRequestedEventHandler,
    };

    if let Some(window) = app.get_webview_window("main") {
        let app_for_nav = app.handle().clone();
        let app_for_win = app.handle().clone();
        let _ = window.with_webview(|webview| unsafe {
            if let Ok(core) = webview.controller().CoreWebView2() {
                if let Ok(settings) = core.Settings() {
                    let _ = settings.SetAreDefaultContextMenusEnabled(false);
                    let _ = settings.SetIsStatusBarEnabled(false);
                    let _ = settings.SetAreDevToolsEnabled(cfg!(debug_assertions));
                }
                // Block top-level navigation to external origins so remote JS never enters app context.
                let mut nav_token = 0i64;
                let nav_handler = NavigationStartingEventHandler::create(Box::new(
                    move |_sender, args| {
                        let Some(args) = args else {
                            return Ok(());
                        };
                        let mut uri_ptr = windows::core::PWSTR::null();
                        if args.Uri(&mut uri_ptr).is_ok() {
                            let uri = take_pwstr(uri_ptr);
                            if !is_allowed_webview_origin(&uri) && uri != "about:blank" {
                                let _ = args.SetCancel(true);
                                if uri.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://")) {
                                    let _ = open_system_browser(&app_for_nav, &uri, false);
                                }
                            }
                        }
                        Ok(())
                    },
                ));
                let _ = core.add_NavigationStarting(&nav_handler, &mut nav_token);

                let mut win_token = 0i64;
                let win_handler = NewWindowRequestedEventHandler::create(Box::new(
                    move |_sender, args| {
                        let Some(args) = args else {
                            return Ok(());
                        };
                        let _ = args.SetHandled(true);
                        let mut uri_ptr = windows::core::PWSTR::null();
                        if args.Uri(&mut uri_ptr).is_ok() {
                            let uri = take_pwstr(uri_ptr);
                            if uri.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://")) {
                                let _ = open_system_browser(&app_for_win, &uri, false);
                            }
                        }
                        Ok(())
                    },
                ));
                let _ = core.add_NewWindowRequested(&win_handler, &mut win_token);

                // Let Windows OS Privacy settings govern mic/camera instead of Edge's browser prompt.
                let mut token = 0i64;
                let handler = PermissionRequestedEventHandler::create(Box::new(
                    |_sender, args| {
                        let Some(args) = args else {
                            return Ok(());
                        };
                        let mut kind = webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PERMISSION_KIND_UNKNOWN_PERMISSION;
                        if args.PermissionKind(&mut kind).is_ok()
                            && (kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                                || kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA)
                        {
                            let mut uri_ptr = windows::core::PWSTR::null();
                            let allowed_origin = if args.Uri(&mut uri_ptr).is_ok() {
                                let uri = take_pwstr(uri_ptr);
                                is_allowed_webview_origin(&uri)
                            } else {
                                false
                            };
                            if allowed_origin {
                                let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                            }
                        }
                        Ok(())
                    },
                ));
                let _ = core.add_PermissionRequested(&handler, &mut token);
            }
        });
    }
}

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
async fn check_app_update() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "windows")]
    {
        let current = env!("CARGO_PKG_VERSION").to_string();
        let res = tauri::async_runtime::spawn_blocking(move || updater::check_for_update(&current))
            .await
            .map_err(|e| {
                eprintln!("[Nexus] check_app_update join error: {e}");
                "Could not check for updates. Please try again.".to_string()
            })??;
        return serde_json::to_value(res).map_err(|e| {
            eprintln!("[Nexus] check_app_update serialize error: {e}");
            "Could not read update details. Please try again.".to_string()
        });
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Use native platform updater.".to_string())
    }
}

#[tauri::command]
async fn pick_save_path(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] default_name: String,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let hwnd_owner = app
            .get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        return tauri::async_runtime::spawn_blocking(move || {
            downloads::pick_save_path(&default_name, hwnd_owner)
        })
        .await
        .map_err(|e| {
            eprintln!("[Nexus] pick_save_path join error: {e}");
            "Could not open save dialog. Please try again.".to_string()
        })?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

#[tauri::command]
async fn pick_save_folder(#[allow(unused_variables)] app: AppHandle) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let hwnd_owner = app
            .get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        return tauri::async_runtime::spawn_blocking(move || {
            downloads::pick_save_folder(hwnd_owner)
        })
        .await
        .map_err(|e| {
            eprintln!("[Nexus] pick_save_folder join error: {e}");
            "Could not open folder picker. Please try again.".to_string()
        })?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

#[tauri::command]
async fn save_bytes_to_path(
    #[allow(unused_variables)] path: String,
    #[allow(unused_variables)] data_base64: String,
) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            downloads::save_bytes_to_path(&path, &data_base64)
        })
        .await
        .map_err(|e| {
            eprintln!("[Nexus] save_bytes_to_path join error: {e}");
            "Could not save file. Please try again.".to_string()
        })?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Not supported on this platform.".to_string())
    }
}

#[tauri::command]
async fn save_bytes_in_folder(
    #[allow(unused_variables)] folder: String,
    #[allow(unused_variables)] file_name: String,
    #[allow(unused_variables)] data_base64: String,
) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            downloads::save_bytes_in_folder(&folder, &file_name, &data_base64)
        })
        .await
        .map_err(|e| {
            eprintln!("[Nexus] save_bytes_in_folder join error: {e}");
            "Could not save file. Please try again.".to_string()
        })?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Not supported on this platform.".to_string())
    }
}

#[tauri::command]
async fn open_downloaded_file(#[allow(unused_variables)] path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        return tauri::async_runtime::spawn_blocking(move || downloads::open_downloaded_file(&path))
            .await
            .map_err(|_| "Could not open file. Please try again.".to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Not supported on this platform.".to_string())
    }
}

#[tauri::command]
async fn reveal_in_folder(#[allow(unused_variables)] path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        return tauri::async_runtime::spawn_blocking(move || downloads::reveal_in_folder(&path))
            .await
            .map_err(|_| "Could not open folder. Please try again.".to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Not supported on this platform.".to_string())
    }
}

#[tauri::command]
async fn install_app_update(
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] url: String,
    #[allow(unused_variables)] sha256: String,
    #[allow(unused_variables)] size: Option<u64>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let expected_size = size.unwrap_or(0);
        return tauri::async_runtime::spawn_blocking(move || {
            updater::download_and_install(&app, &url, &sha256, expected_size)
        })
        .await
        .map_err(|e| {
            eprintln!("[Nexus] install_app_update join error: {e}");
            "Could not start update install. Please try again.".to_string()
        })?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Use native platform updater.".to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_opener::init());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.on_window_event(|window, event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            if window.label() == "main" {
                let minimize = window
                    .app_handle()
                    .state::<DesktopClosePrefs>()
                    .minimize_to_tray
                    .load(Ordering::Relaxed);
                if minimize {
                    let _ = window.emit("nexus-window-hidden", ());
                    let _ = window.hide();
                    api.prevent_close();
                } else {
                    api.prevent_close();
                    let _ = window.emit("nexus-app-closing", ());
                    let app_handle = window.app_handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(350));
                        app_handle.exit(0);
                    });
                }
            }
        }
    });

    builder
        .manage(OAuthSessionState {
            session_seq: Arc::new(AtomicU64::new(0)),
        })
        .manage(DesktopClosePrefs {
            minimize_to_tray: AtomicBool::new(true),
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            file_lock: std::sync::Mutex::new(()),
        })
        .setup(|_app| {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                let saved = load_close_pref(_app.handle());
                _app.state::<DesktopClosePrefs>()
                    .minimize_to_tray
                    .store(saved, Ordering::Relaxed);
            }
            #[cfg(target_os = "windows")]
            {
                configure_desktop_webview(_app);
                if updater::take_last_update_failure() {
                    let _ = win_notifications::show_windows_toast(
                        _app.handle(),
                        win_notifications::DesktopNotificationPayload {
                            title: "Update could not be applied".to_string(),
                            body: "Close Nexus and try updating again, or download the latest release manually.".to_string(),
                            category: Some("system".to_string()),
                            group_name: None,
                            sender_name: None,
                            target: Some("app:update".to_string()),
                            sent_at_ms: None,
                            tag: Some("update-failed".to_string()),
                            badge_key: None,
                            badge_png_base64: None,
                            silent: Some(false),
                        },
                    );
                }
                if let Err(err) = win_notifications::ensure_identity() {
                    eprintln!("[Nexus] Windows notification identity setup warning: {err}");
                }
            }
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            setup_desktop_tray(_app);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            start_oauth_browser_auth,
            cancel_oauth_browser_auth,
            send_desktop_notification,
            get_app_version,
            check_app_update,
            install_app_update,
            get_minimize_to_tray,
            set_minimize_to_tray,
            get_launch_on_startup,
            set_launch_on_startup,
            pick_save_path,
            pick_save_folder,
            save_bytes_to_path,
            save_bytes_in_folder,
            open_downloaded_file,
            reveal_in_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nexus client");
}
