use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Emitter, Manager};
use windows::core::{w, HSTRING, IInspectable, PCWSTR};
use windows::Data::Xml::Dom::XmlDocument;
use windows::Foundation::TypedEventHandler;
use windows::UI::Notifications::{
    ToastActivatedEventArgs, ToastNotification, ToastNotificationManager,
};
use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
    REG_OPTION_NON_VOLATILE, REG_SZ,
};
use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

pub const APP_ID: &str = "com.spandan.nexus";
const APP_NAME: &str = "Nexus";
const MAX_BADGE_BYTES: usize = 64 * 1024;
const MAX_BADGE_FILES: usize = 150;
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

fn identity_cache() -> &'static Mutex<Option<PathBuf>> {
    static CACHE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

#[derive(Debug, Clone)]
pub struct DesktopNotificationPayload {
    pub title: String,
    pub body: String,
    pub category: Option<String>,
    pub group_name: Option<String>,
    pub sender_name: Option<String>,
    pub target: Option<String>,
    pub sent_at_ms: Option<i64>,
    pub tag: Option<String>,
    pub badge_key: Option<String>,
    pub badge_png_base64: Option<String>,
    pub silent: Option<bool>,
}

fn notif_root_dir() -> Result<PathBuf, String> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| "Could not locate local app data folder.".to_string())?;
    let dir = base.join("Nexus").join("notifications");
    fs::create_dir_all(dir.join("badges")).map_err(|e| {
        eprintln!("[NexusNotifications] Failed to create notification cache dir: {e}");
        "Could not prepare notification assets.".to_string()
    })?;
    Ok(dir)
}

fn clamp(v: f32, lo: f32, hi: f32) -> f32 {
    if v < lo {
        lo
    } else if v > hi {
        hi
    } else {
        v
    }
}

fn dist_to_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let abx = bx - ax;
    let aby = by - ay;
    let denom = abx * abx + aby * aby;
    let t = if denom > 0.0 {
        clamp(((px - ax) * abx + (py - ay) * aby) / denom, 0.0, 1.0)
    } else {
        0.0
    };
    let dx = px - (ax + t * abx);
    let dy = py - (ay + t * aby);
    (dx * dx + dy * dy).sqrt()
}

/// Renders a crisp 256×256 anti-aliased monochrome Nexus "N" PNG icon for Action Center
/// & AUMID registration so unbundled `.exe` builds never show blurry upscaled icons.
fn render_nexus_icon_png(size: u32) -> Result<Vec<u8>, String> {
    let mut pixels = vec![0u8; (size * size * 4) as usize];
    let s = size as f32;
    let half = s * 0.5;
    let corner_r = s * 0.22;
    let rect_half = s * 0.46;

    // Stylized geometric "N" matching src-tauri/icons/icon.png
    let x_l = s * 0.28;
    let x_r = s * 0.72;
    let y_t = s * 0.26;
    let y_b = s * 0.74;
    let stroke = s * 0.072;

    for y in 0..size {
        for x in 0..size {
            let px = x as f32 + 0.5;
            let py = y as f32 + 0.5;

            // Rounded-square dark badge SDF
            let qx = (px - half).abs() - (rect_half - corner_r);
            let qy = (py - half).abs() - (rect_half - corner_r);
            let outside = (qx.max(0.0) * qx.max(0.0) + qy.max(0.0) * qy.max(0.0)).sqrt();
            let inside = qx.max(qy).min(0.0);
            let badge_sdf = outside + inside - corner_r;
            let badge_alpha = clamp(0.5 - badge_sdf, 0.0, 1.0);

            if badge_alpha <= 0.0 {
                continue;
            }

            // Subtle dark vertical gradient (#0E0E12 -> #050507) + hairline rim
            let t = py / s;
            let mut r = 16.0 - t * 10.0;
            let mut g = 16.0 - t * 10.0;
            let mut b = 20.0 - t * 11.0;

            let border = clamp(1.0 - (badge_sdf + 1.5).abs() * 0.65, 0.0, 1.0) * 0.28;
            r += border * (220.0 - r);
            g += border * (220.0 - g);
            b += border * (232.0 - b);

            // White rounded-cap "N" strokes
            let d1 = dist_to_segment(px, py, x_l, y_b, x_l, y_t);
            let d2 = dist_to_segment(px, py, x_l, y_t, x_r, y_b);
            let d3 = dist_to_segment(px, py, x_r, y_b, x_r, y_t);
            let n_dist = d1.min(d2).min(d3) - stroke;
            let n_alpha = clamp(0.5 - n_dist, 0.0, 1.0);

            r = r * (1.0 - n_alpha) + 247.0 * n_alpha;
            g = g * (1.0 - n_alpha) + 247.0 * n_alpha;
            b = b * (1.0 - n_alpha) + 250.0 * n_alpha;

            let idx = ((y * size + x) * 4) as usize;
            pixels[idx] = clamp(r, 0.0, 255.0) as u8;
            pixels[idx + 1] = clamp(g, 0.0, 255.0) as u8;
            pixels[idx + 2] = clamp(b, 0.0, 255.0) as u8;
            pixels[idx + 3] = clamp(badge_alpha * 255.0, 0.0, 255.0) as u8;
        }
    }

    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, size, size);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| {
            eprintln!("[NexusNotifications] PNG header error: {e}");
            "Could not prepare notification icon.".to_string()
        })?;
        writer.write_image_data(&pixels).map_err(|e| {
            eprintln!("[NexusNotifications] PNG write error: {e}");
            "Could not prepare notification icon.".to_string()
        })?;
    }
    Ok(out)
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn write_hkcu_aumid(app_icon_path: &Path) -> Result<(), String> {
    let subkey_wide = to_wide_null(&format!(r"SOFTWARE\Classes\AppUserModelId\{APP_ID}"));
    let mut hkey = HKEY::default();

    let status = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey_wide.as_ptr()),
            None,
            None,
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            None,
            &mut hkey,
            None,
        )
    };
    if status != ERROR_SUCCESS {
        return Err("Could not register desktop notifications.".to_string());
    }

    let set_sz = |name: &str, value: &str| -> Result<(), String> {
        let name_w = to_wide_null(name);
        let val_w = to_wide_null(value);
        let bytes = unsafe {
            std::slice::from_raw_parts(val_w.as_ptr() as *const u8, val_w.len() * 2)
        };
        let st = unsafe {
            RegSetValueExW(
                hkey,
                PCWSTR(name_w.as_ptr()),
                None,
                REG_SZ,
                Some(bytes),
            )
        };
        if st != ERROR_SUCCESS {
            return Err("Could not register desktop notifications.".to_string());
        }
        Ok(())
    };

    let icon_str = app_icon_path.to_string_lossy();
    let res = set_sz("DisplayName", APP_NAME)
        .and_then(|_| set_sz("IconBackgroundColor", "FF0A0A0C"))
        .and_then(|_| set_sz("IconUri", &icon_str));

    unsafe {
        let _ = RegCloseKey(hkey);
    }

    res
}

fn badge_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Ensures the Nexus AUMID is set on the current process and registered under HKCU
/// (zero admin privileges, zero PowerShell). Returns the cached 256×256 app icon path.
pub fn ensure_identity() -> Result<PathBuf, String> {
    let _guard = identity_cache()
        .lock()
        .map_err(|_| "Notification lock unavailable.".to_string())?;
    let mut cached_ref = _guard;
    if let Some(ref cached) = *cached_ref {
        if cached.exists() {
            return Ok(cached.clone());
        }
    }
    let root = notif_root_dir()?;
    let icon_path = root.join("nexus-app-icon.png");
    if !icon_path.exists()
        || fs::metadata(&icon_path)
            .map(|m| m.len() < 1024)
            .unwrap_or(true)
    {
        let png_bytes = render_nexus_icon_png(256)?;
        let tmp_icon = root.join(format!("nexus-app-icon.{}.tmp", std::process::id()));
        fs::write(&tmp_icon, &png_bytes).map_err(|e| {
            let _ = fs::remove_file(&tmp_icon);
            eprintln!("[NexusNotifications] Failed to write app icon PNG: {e}");
            "Could not prepare notification icon.".to_string()
        })?;
        if fs::rename(&tmp_icon, &icon_path).is_err() {
            let _ = fs::remove_file(&tmp_icon);
            if !icon_path.exists() {
                return Err("Could not prepare notification icon.".to_string());
            }
        }
    }

    unsafe {
        if let Err(e) = SetCurrentProcessExplicitAppUserModelID(w!("com.spandan.nexus")) {
            eprintln!("[NexusNotifications] SetCurrentProcessExplicitAppUserModelID warning: {e}");
        }
    }

    write_hkcu_aumid(&icon_path)?;
    *cached_ref = Some(icon_path.clone());
    Ok(icon_path)
}

fn is_valid_launch_target(target: &str) -> bool {
    !target.is_empty()
        && target.len() <= 128
        && target
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'-'))
}

fn is_reserved_stem(s: &str) -> bool {
    matches!(
        s.to_ascii_uppercase().as_str(),
        "CON"
            | "CONIN$"
            | "CONOUT$"
            | "CLOCK$"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM0"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT0"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn prune_badge_dir(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let ext = p.extension().and_then(|x| x.to_str());
            if ext == Some("tmp") {
                if let Ok(modified) = e.metadata().and_then(|m| m.modified()) {
                    if modified.elapsed().is_ok_and(|d| d.as_secs() > 300) {
                        let _ = fs::remove_file(&p);
                    }
                }
                return None;
            }
            if ext != Some("png") {
                return None;
            }
            let modified = e.metadata().ok()?.modified().ok()?;
            Some((modified, p))
        })
        .collect();
    if files.len() <= MAX_BADGE_FILES {
        return;
    }
    files.sort_by_key(|(t, _)| *t);
    let drop_count = files.len() - MAX_BADGE_FILES;
    for (_, p) in files.into_iter().take(drop_count) {
        let _ = fs::remove_file(p);
    }
}

fn sanitize_key(raw: &str, max_len: usize) -> String {
    let clean: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(max_len)
        .collect();
    if is_reserved_stem(&clean) {
        format!("b_{clean}")
    } else {
        clean
    }
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if clean.is_empty() || clean.len() % 4 != 0 {
        return None;
    }

    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };

    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    let num_chunks = clean.len() / 4;
    for (idx, chunk) in clean.chunks_exact(4).enumerate() {
        let is_last = idx + 1 == num_chunks;
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' || (b & 0x0f) != 0 {
                return None;
            }
        } else {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] == b'=' {
                if !is_last || (c & 0x03) != 0 {
                    return None;
                }
            } else {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Some(out)
}

fn has_safe_badge_png_ihdr(bytes: &[u8]) -> bool {
    if bytes.len() < 24 || &bytes[12..16] != b"IHDR" {
        return false;
    }
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    w > 0 && h > 0 && w <= 1024 && h <= 1024
}

fn write_badge_png(badge_key: &str, b64: &str) -> Option<PathBuf> {
    let safe_key = sanitize_key(badge_key, 64);
    if safe_key.is_empty() {
        return None;
    }
    let trimmed = b64
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(b64);
    if trimmed.len() > (MAX_BADGE_BYTES * 4) / 3 + 16 {
        return None;
    }
    let bytes = decode_base64(trimmed)?;
    if bytes.len() < 24
        || bytes.len() > MAX_BADGE_BYTES
        || bytes[..8] != PNG_MAGIC
        || !has_safe_badge_png_ihdr(&bytes)
    {
        return None;
    }

    let _guard = badge_lock().lock().ok()?;
    let root = notif_root_dir().ok()?;
    let badges_dir = root.join("badges");
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in &bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    let content_tag = format!("{:08x}", h as u32);
    let path = badges_dir.join(format!("{safe_key}_{content_tag}.png"));
    if path.exists() {
        #[cfg(target_os = "windows")]
        let opened = {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_WRITE_ATTRIBUTES: u32 = 0x0100;
            fs::OpenOptions::new().access_mode(FILE_WRITE_ATTRIBUTES).open(&path)
        };
        #[cfg(not(target_os = "windows"))]
        let opened = fs::OpenOptions::new().write(true).open(&path);
        if let Ok(f) = opened {
            let _ = f.set_modified(SystemTime::now());
        }
        return Some(path);
    }
    static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp_path = badges_dir.join(format!("{safe_key}_{content_tag}.{}.{}.tmp", std::process::id(), seq));
    let mut tmp_file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .ok()?;
    if std::io::Write::write_all(&mut tmp_file, &bytes).is_err() {
        drop(tmp_file);
        let _ = fs::remove_file(&tmp_path);
        return None;
    }
    drop(tmp_file);
    if fs::rename(&tmp_path, &path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        if !path.exists() {
            return None;
        }
    }
    prune_badge_dir(&badges_dir);
    Some(path)
}

fn path_to_file_uri(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 16);
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'/' | b':' => {
                encoded.push(byte as char);
            }
            _ => {
                encoded.push('%');
                let hex = b"0123456789ABCDEF";
                encoded.push(hex[(byte >> 4) as usize] as char);
                encoded.push(hex[(byte & 0x0F) as usize] as char);
            }
        }
    }
    format!("file:///{encoded}")
}

fn is_unsafe_xml_char(ch: char) -> bool {
    let cp = ch as u32;
    // Preserve U+200D (ZWJ) so multi-codepoint ZWJ emojis render properly in Windows toasts.
    (cp < 0x20 && ch != '\n' && ch != '\r' && ch != '\t')
        || (0x7F..=0x9F).contains(&cp)
        || (0x200B..=0x200C).contains(&cp)
        || (0x200E..=0x200F).contains(&cp)
        || (0x202A..=0x202E).contains(&cp)
        || (0x2060..=0x2069).contains(&cp)
        || (0xFDD0..=0xFDEF).contains(&cp)
        || cp == 0xFEFF
        || (cp & 0xFFFE) == 0xFFFE
}

fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        // Strip disallowed XML 1.0 controls, C1 controls, bidi/zero-width spoofing chars, and non-characters.
        if is_unsafe_xml_char(ch) {
            continue;
        }
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Converts Unix epoch milliseconds to RFC 3339 UTC string (`YYYY-MM-DDTHH:MM:SSZ`)
/// using Howard Hinnant's civil-from-days algorithm (zero chrono dependency).
fn epoch_ms_to_rfc3339(epoch_ms: i64) -> String {
    let secs = epoch_ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn fnv1a_short_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in input.bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn truncate_chars(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

fn resolve_toast_metadata(payload: &DesktopNotificationPayload) -> (String, String, &'static str, &'static str) {
    let category = payload.category.as_deref().unwrap_or("system");
    let raw_title = truncate_chars(&payload.title, 120);
    let raw_body = truncate_chars(&payload.body, 360);
    let sender = payload
        .sender_name
        .as_deref()
        .map(|s| truncate_chars(s, 80))
        .filter(|s| !s.is_empty());
    let group_name = payload
        .group_name
        .as_deref()
        .map(|s| truncate_chars(s, 80))
        .filter(|s| !s.is_empty());

    match category {
        // Future group chat layout (WhatsApp / Telegram / Discord style):
        // Group name on top -> "@sender: preview", attribution "Groups"
        "group_message" => {
            let line1 = group_name.unwrap_or_else(|| {
                if raw_title.is_empty() {
                    "Group Chat".to_string()
                } else {
                    raw_title.clone()
                }
            });
            let line2 = match sender {
                Some(s) => {
                    let clean_sender = s.trim_start_matches('@').trim();
                    let handle = format!("@{clean_sender}");
                    let prefix = format!("{handle}:");
                    let lower_body = raw_body.to_ascii_lowercase();
                    let stripped_body = if !clean_sender.is_empty()
                        && lower_body.starts_with(&prefix.to_ascii_lowercase())
                    {
                        raw_body[prefix.len()..].trim().to_string()
                    } else if !clean_sender.is_empty()
                        && lower_body.starts_with(&format!("{}:", clean_sender.to_ascii_lowercase()))
                    {
                        raw_body[clean_sender.len() + 1..].trim().to_string()
                    } else {
                        raw_body
                    };
                    if stripped_body.is_empty() {
                        handle
                    } else {
                        format!("{handle}: {stripped_body}")
                    }
                }
                None => raw_body,
            };
            (line1, line2, "Groups", "groups")
        }
        // Friend DM layout: "@sender" -> preview, attribution "Friends"
        "message" => {
            let line1 = if !raw_title.is_empty() {
                raw_title
            } else if let Some(s) = sender {
                if s.starts_with('@') { s } else { format!("@{s}") }
            } else {
                "Nexus".to_string()
            };
            let line2 = if raw_body.is_empty() {
                "New encrypted message".to_string()
            } else {
                raw_body
            };
            (line1, line2, "Friends", "friends")
        }
        "friend_request_received" => (
            if raw_title.is_empty() { "Friend Request".to_string() } else { raw_title },
            raw_body,
            "Friends · Requests",
            "requests",
        ),
        "friend_request_accepted" | "friend_request_sent" | "friend_request_declined" => (
            if raw_title.is_empty() { "Friends".to_string() } else { raw_title },
            raw_body,
            "Friends",
            "friends",
        ),
        _ => (
            if raw_title.is_empty() { "Nexus".to_string() } else { raw_title },
            raw_body,
            "System",
            "system",
        ),
    }
}

fn build_toast_xml(
    line1: &str,
    line2: &str,
    attribution: &str,
    target: &str,
    logo_uri: &str,
    sent_at_ms: i64,
    silent: bool,
) -> String {
    let ts_attr = epoch_ms_to_rfc3339(sent_at_ms);
    let audio_xml = if silent {
        r#"<audio silent="true"/>"#
    } else {
        r#"<audio src="ms-winsoundevent:Notification.IM"/>"#
    };

    format!(
        r#"<toast launch="{launch}" duration="short" displayTimestamp="{ts}"><visual><binding template="ToastGeneric"><image placement="appLogoOverride" hint-crop="circle" src="{logo}"/><text>{line1}</text><text>{line2}</text><text placement="attribution">{attribution}</text></binding></visual>{audio}</toast>"#,
        launch = escape_xml(target),
        ts = escape_xml(&ts_attr),
        logo = escape_xml(logo_uri),
        line1 = escape_xml(line1),
        line2 = escape_xml(line2),
        attribution = escape_xml(attribution),
        audio = audio_xml,
    )
}

pub fn show_windows_toast(
    app: &AppHandle,
    payload: DesktopNotificationPayload,
) -> Result<(), String> {
    let default_icon = ensure_identity()?;

    let badge_path = match (
        payload.badge_key.as_deref(),
        payload.badge_png_base64.as_deref(),
    ) {
        (Some(key), Some(b64)) => write_badge_png(key, b64),
        _ => None,
    };
    let logo_uri = path_to_file_uri(badge_path.as_deref().unwrap_or(&default_icon));

    let (line1, line2, attribution, group_id) = resolve_toast_metadata(&payload);
    let target = payload
        .target
        .as_deref()
        .map(|s| truncate_chars(s, 128))
        .filter(|s| is_valid_launch_target(s))
        .unwrap_or_default();

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let sent_at_ms = payload
        .sent_at_ms
        .filter(|&ms| ms > 1_000_000_000_000 && ms < 4_102_444_800_000)
        .unwrap_or(now_ms);
    let silent = payload.silent.unwrap_or(true);

    let xml = build_toast_xml(&line1, &line2, attribution, &target, &logo_uri, sent_at_ms, silent);

    let xml_doc = XmlDocument::new().map_err(|e| {
        eprintln!("[NexusNotifications] XmlDocument::new failed: {e}");
        "Could not display desktop notification.".to_string()
    })?;
    xml_doc.LoadXml(&HSTRING::from(xml)).map_err(|e| {
        eprintln!("[NexusNotifications] XmlDocument::LoadXml failed: {e}");
        "Could not display desktop notification.".to_string()
    })?;

    let toast = ToastNotification::CreateToastNotification(&xml_doc).map_err(|e| {
        eprintln!("[NexusNotifications] CreateToastNotification failed: {e}");
        "Could not display desktop notification.".to_string()
    })?;

    let _ = toast.SetGroup(&HSTRING::from(group_id));
    let raw_tag = payload
        .tag
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&target);
    if !raw_tag.is_empty() {
        let _ = toast.SetTag(&HSTRING::from(fnv1a_short_hex(raw_tag)));
    }

    let app_handle = app.clone();
    let fallback_target = target.clone();
    let handler = TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, args| {
        let launch_target = args
            .as_ref()
            .and_then(|insp| {
                use windows::core::Interface;
                insp.cast::<ToastActivatedEventArgs>().ok()
            })
            .and_then(|a| a.Arguments().ok())
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| fallback_target.clone());

        if let Some(window) = app_handle.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        if is_valid_launch_target(&launch_target) {
            let _ = app_handle.emit("nexus-open-conversation-native", launch_target);
        }
        Ok(())
    });
    let _ = toast.Activated(&handler);

    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))
        .map_err(|e| {
            eprintln!("[NexusNotifications] CreateToastNotifierWithId failed: {e}");
            "Could not display desktop notification.".to_string()
        })?;
    notifier.Show(&toast).map_err(|e| {
        eprintln!("[NexusNotifications] Toast Show failed: {e}");
        "Could not display desktop notification.".to_string()
    })?;

    Ok(())
}
