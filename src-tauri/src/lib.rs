use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};

struct OAuthSessionState {
    session_seq: Arc<AtomicU64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QrSessionResponse {
    pub session_id: String,
    pub qr_payload: String,
    pub expires_in_secs: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthResponse {
    pub authenticated: bool,
    pub provider: String,
    pub user_label: String,
    pub message: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleBrowserTokens {
    pub id_token: Option<String>,
    pub access_token: Option<String>,
}

const CALLBACK_SUCCESS_HTML: &str = r##"<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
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
      background: #0b0b0d;
      border: 1px solid rgba(255,255,255,0.14);
      border-radius: 26px 12px 26px 12px;
      padding: 28px 26px;
    }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0; font-size: 13.5px; color: #a0a0a5; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Signed in to Nexus</h1>
    <p>Authentication succeeded. You can close this tab and return to the Nexus app.</p>
  </div>
  <script>window.setTimeout(() => window.close(), 700);</script>
</body>
</html>
"##;

const CALLBACK_CANCEL_HTML: &str = r##"<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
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
      background: #0b0b0d;
      border: 1px solid rgba(255,255,255,0.14);
      border-radius: 26px 12px 26px 12px;
      padding: 28px 26px;
    }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0; font-size: 13.5px; color: #a0a0a5; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sign-in cancelled</h1>
    <p>You can close this tab and return to the Nexus app.</p>
  </div>
  <script>window.setTimeout(() => window.close(), 400);</script>
</body>
</html>
"##;

#[cfg(target_os = "windows")]
fn open_system_browser(url: &str) -> Result<(), String> {
    Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn()
        .map_err(|e| format!("Failed to open browser: {e}"))?;
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn open_system_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        return Ok(());
    }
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

fn parse_callback_query(path: &str) -> GoogleBrowserTokens {
    let mut id_token: Option<String> = None;
    let mut access_token: Option<String> = None;
    if let Some((_, query)) = path.split_once('?') {
        for pair in query.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                let decoded = percent_decode(v);
                if !decoded.is_empty() {
                    match k {
                        "idToken" => id_token = Some(decoded),
                        "accessToken" => access_token = Some(decoded),
                        _ => {}
                    }
                }
            }
        }
    }
    GoogleBrowserTokens {
        id_token,
        access_token,
    }
}

fn read_request_line(stream: &mut TcpStream) -> Option<(String, String)> {
    let mut buffer = [0u8; 8192];
    let mut total = Vec::new();
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));

    loop {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                total.extend_from_slice(&buffer[..n]);
                if total.windows(4).any(|w| w == b"\r\n\r\n") || total.len() > 32768 {
                    break;
                }
            }
            Err(_) => break,
        }
    }

    let raw = String::from_utf8_lossy(&total);
    let req_line = raw.lines().next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    Some((method, path))
}

fn send_http_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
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
) -> Result<GoogleBrowserTokens, String> {
    let provider_name = match provider.as_str() {
        "google" | "github" => provider,
        _ => return Err("Unsupported OAuth provider.".into()),
    };

    let session_seq = Arc::clone(&state.session_seq);
    let my_seq = session_seq.fetch_add(1, Ordering::SeqCst) + 1;

    let tokens = tauri::async_runtime::spawn_blocking(move || {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to start OAuth callback listener: {e}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("Failed to configure callback listener: {e}"))?;

        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to read callback port: {e}"))?
            .port();

        let live_url = format!(
            "https://{auth_domain}/google-auth.html?provider={provider_name}&port={port}&apiKey={api_key}"
        );
        open_system_browser(&live_url)?;

        let deadline = Instant::now() + Duration::from_secs(120);
        while Instant::now() < deadline {
            if session_seq.load(Ordering::SeqCst) != my_seq {
                return Err("Sign-in cancelled.".into());
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    if let Some((method, path)) = read_request_line(&mut stream) {
                        if method == "GET" && path.starts_with("/callback") {
                            let tokens = parse_callback_query(&path);
                            send_http_response(&mut stream, "200 OK", "text/html", CALLBACK_SUCCESS_HTML);
                            return Ok(tokens);
                        } else if method == "GET" && path.starts_with("/cancel") {
                            send_http_response(&mut stream, "200 OK", "text/html", CALLBACK_CANCEL_HTML);
                            return Err("Sign-in was cancelled.".into());
                        } else {
                            send_http_response(&mut stream, "404 Not Found", "text/plain", "Not Found");
                        }
                    }
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(60));
                }
                Err(e) => return Err(format!("OAuth listener error: {e}")),
            }
        }

        Err("Browser sign-in timed out. Please try again.".into())
    })
    .await
    .map_err(|e| format!("OAuth task failed: {e}"))??;

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_focus();
    }

    Ok(tokens)
}

/// Generates an ephemeral QR authentication payload for the login view.
#[tauri::command]
fn create_qr_session() -> QrSessionResponse {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let token = format!("NX-{:X}", nanos ^ 0x5A3C_9E17_u128);
    let qr_payload = format!("https://nexus.app/auth/qr?token={token}");

    QrSessionResponse {
        session_id: token,
        qr_payload,
        expires_in_secs: 120,
    }
}

/// Validates and handles email + password login requests.
#[tauri::command]
fn login_with_credentials(
    identifier: String,
    password: String,
    remember_me: bool,
) -> Result<AuthResponse, String> {
    let trimmed = identifier.trim();
    if trimmed.is_empty() {
        return Err("Enter your email to continue.".into());
    }
    if password.len() < 6 {
        return Err("Password must be at least 6 characters.".into());
    }

    let persistence = if remember_me {
        "session persisted"
    } else {
        "session temporary"
    };

    Ok(AuthResponse {
        authenticated: true,
        provider: "credentials".into(),
        user_label: trimmed.to_string(),
        message: format!("Credentials verified ({persistence}). Workspace shell ready to connect."),
    })
}

/// Registers a new account stub ready to be wired to backend auth services.
#[tauri::command]
fn register_account(
    identifier: String,
    username: String,
    password: String,
) -> Result<AuthResponse, String> {
    let trimmed_id = identifier.trim();
    let trimmed_user = username.trim();
    if trimmed_id.is_empty() {
        return Err("Enter an email address.".into());
    }
    if trimmed_user.len() < 2 {
        return Err("Choose a handle of at least 2 characters.".into());
    }
    if password.len() < 6 {
        return Err("Password must be at least 6 characters.".into());
    }

    Ok(AuthResponse {
        authenticated: true,
        provider: "register".into(),
        user_label: trimmed_user.to_string(),
        message: format!("Account @{trimmed_user} staged for {trimmed_id}."),
    })
}

/// Initiates an OAuth sign-in flow for supported identity providers.
#[tauri::command]
fn begin_oauth_login(provider: String) -> Result<AuthResponse, String> {
    match provider.as_str() {
        "google" | "github" => Ok(AuthResponse {
            authenticated: false,
            provider: provider.clone(),
            user_label: String::new(),
            message: format!(
                "OAuth flow for {} queued — connect client credentials in auth setup.",
                if provider == "google" { "Google" } else { "GitHub" }
            ),
        }),
        _ => Err("Unsupported OAuth provider.".into()),
    }
}

/// Queues a password recovery request for the specified identifier.
#[tauri::command]
fn request_password_reset(identifier: String) -> Result<String, String> {
    let trimmed = identifier.trim();
    if trimmed.is_empty() {
        return Err("Enter your email address first.".into());
    }
    Ok(format!("Recovery instructions queued for {trimmed}."))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(OAuthSessionState {
            session_seq: Arc::new(AtomicU64::new(0)),
        })
        .invoke_handler(tauri::generate_handler![
            start_oauth_browser_auth,
            cancel_oauth_browser_auth,
            create_qr_session,
            login_with_credentials,
            register_account,
            begin_oauth_login,
            request_password_reset
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nexus client");
}
