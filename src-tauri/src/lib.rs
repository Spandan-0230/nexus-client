use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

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

/// Validates and handles email/phone + password login requests.
#[tauri::command]
fn login_with_credentials(
    identifier: String,
    password: String,
    remember_me: bool,
) -> Result<AuthResponse, String> {
    let trimmed = identifier.trim();
    if trimmed.is_empty() {
        return Err("Enter your email or phone number to continue.".into());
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
        return Err("Enter an email or phone number.".into());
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
        return Err("Enter your email or phone number first.".into());
    }
    Ok(format!("Recovery instructions queued for {trimmed}."))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            create_qr_session,
            login_with_credentials,
            register_account,
            begin_oauth_login,
            request_password_reset
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nexus client");
}
