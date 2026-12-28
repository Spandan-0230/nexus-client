#[cfg(target_os = "windows")]
use std::fs::OpenOptions;
#[cfg(target_os = "windows")]
use std::io::Write;
#[cfg(target_os = "windows")]
use std::path::{Path, PathBuf};
#[cfg(target_os = "windows")]
use std::process::Command;

#[cfg(target_os = "windows")]
const MAX_SAVE_BYTES: usize = 12 * 1024 * 1024;
#[cfg(target_os = "windows")]
const MAX_BASE64_LEN: usize = 17_000_000;

#[cfg(target_os = "windows")]
fn is_blocked_open_extension(path: &Path) -> bool {
    let ext = match path.extension().and_then(|e| e.to_str()) {
        Some(e) => e.to_ascii_lowercase(),
        None => return false,
    };
    matches!(
        ext.as_str(),
        "exe"
            | "bat"
            | "cmd"
            | "com"
            | "scr"
            | "msi"
            | "msp"
            | "ps1"
            | "psm1"
            | "vbs"
            | "vbe"
            | "js"
            | "jse"
            | "wsf"
            | "wsh"
            | "hta"
            | "cpl"
            | "lnk"
            | "reg"
            | "dll"
            | "jar"
            | "appx"
            | "msix"
            | "pif"
            | "scf"
            | "chm"
            | "url"
            | "application"
            | "msc"
            | "gadget"
            | "diagcab"
    )
}

#[cfg(target_os = "windows")]
fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    if input.len() > MAX_BASE64_LEN {
        return Err("File exceeds allowed download size limit.".to_string());
    }
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return Err("File data could not be decoded.".to_string()),
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

#[cfg(target_os = "windows")]
fn is_windows_reserved_name(name: &str) -> bool {
    let base = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches([' ', '.'])
        .to_ascii_uppercase();
    matches!(
        base.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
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

#[cfg(target_os = "windows")]
fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| {
            if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(|c| c == '.' || c == ' ');
    let base = if trimmed.is_empty() {
        "nexus_download".to_string()
    } else {
        trimmed.chars().take(120).collect()
    };
    if is_windows_reserved_name(&base) {
        format!("_{base}").chars().take(120).collect()
    } else {
        base
    }
}

#[cfg(target_os = "windows")]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(target_os = "windows")]
fn from_wide_buf(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

#[cfg(target_os = "windows")]
fn create_unique_file_and_write(
    folder: &Path,
    raw_name: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    let safe = sanitize_filename(raw_name);
    let stem = Path::new(&safe)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let ext = Path::new(&safe)
        .extension()
        .and_then(|s| s.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();

    let try_create = |candidate: PathBuf| -> Result<Option<PathBuf>, String> {
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(mut file) => {
                if let Err(e) = file.write_all(bytes) {
                    drop(file);
                    let _ = std::fs::remove_file(&candidate);
                    eprintln!("[NexusDownloads] write failed: {e}");
                    return Err(
                        "Could not save file. Check permissions and free space.".to_string(),
                    );
                }
                Ok(Some(candidate))
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(None),
            Err(e) => {
                eprintln!("[NexusDownloads] create_new failed: {e}");
                Err("Could not save file. Check permissions and free space.".to_string())
            }
        }
    };

    if let Some(path) = try_create(folder.join(&safe))? {
        return Ok(path);
    }
    for n in 1..1000 {
        if let Some(path) = try_create(folder.join(format!("{stem} ({n}){ext}")))? {
            return Ok(path);
        }
    }
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let fallback = folder.join(format!("{stem}-{ts}{ext}"));
    try_create(fallback)?
        .ok_or_else(|| "Could not choose a unique file name.".to_string())
}

#[cfg(target_os = "windows")]
mod win_ffi {
    use std::ffi::c_void;

    #[repr(C)]
    pub struct OPENFILENAMEW {
        pub l_struct_size: u32,
        pub hwnd_owner: *mut c_void,
        pub h_instance: *mut c_void,
        pub lpstr_filter: *const u16,
        pub lpstr_custom_filter: *mut u16,
        pub n_max_cust_filter: u32,
        pub n_filter_index: u32,
        pub lpstr_file: *mut u16,
        pub n_max_file: u32,
        pub lpstr_file_title: *mut u16,
        pub n_max_file_title: u32,
        pub lpstr_initial_dir: *const u16,
        pub lpstr_title: *const u16,
        pub flags: u32,
        pub n_file_offset: u16,
        pub n_file_extension: u16,
        pub lpstr_def_ext: *const u16,
        pub l_cust_data: isize,
        pub lpfn_hook: *mut c_void,
        pub lp_template_name: *const u16,
        pub pv_reserved: *mut c_void,
        pub dw_reserved: u32,
        pub flags_ex: u32,
    }

    #[repr(C)]
    pub struct BROWSEINFOW {
        pub hwnd_owner: *mut c_void,
        pub pidl_root: *const c_void,
        pub psz_display_name: *mut u16,
        pub lpsz_title: *const u16,
        pub ul_flags: u32,
        pub lpfn: *mut c_void,
        pub l_param: isize,
        pub i_image: i32,
    }

    pub const OFN_OVERWRITEPROMPT: u32 = 0x0000_0002;
    pub const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    pub const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
    pub const BIF_RETURNONLYFSDIRS: u32 = 0x0000_0001;
    pub const BIF_NEWDIALOGSTYLE: u32 = 0x0000_0040;
    pub const SW_SHOWNORMAL: i32 = 1;
    pub const COINIT_APARTMENTTHREADED: u32 = 0x2;

    #[link(name = "comdlg32")]
    extern "system" {
        pub fn GetSaveFileNameW(ofn: *mut OPENFILENAMEW) -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        pub fn SHBrowseForFolderW(bi: *mut BROWSEINFOW) -> *mut c_void;
        pub fn SHGetPathFromIDListW(pidl: *const c_void, psz_path: *mut u16) -> i32;
        pub fn ShellExecuteW(
            hwnd: *mut c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    #[link(name = "ole32")]
    extern "system" {
        pub fn CoInitializeEx(pv_reserved: *mut c_void, dw_co_init: u32) -> i32;
        pub fn CoUninitialize();
        pub fn CoTaskMemFree(pv: *mut c_void);
    }
}

#[cfg(target_os = "windows")]
pub fn pick_save_path(default_name: &str, hwnd_owner: isize) -> Result<Option<String>, String> {
    let safe_name = sanitize_filename(default_name);
    let mut file_buf = vec![0u16; 1024];
    for (i, unit) in safe_name.encode_utf16().take(file_buf.len() - 1).enumerate() {
        file_buf[i] = unit;
    }
    let filter: Vec<u16> = "All files\0*.*\0\0".encode_utf16().collect();
    let title = to_wide_null("Save attachment");
    let ext_opt = Path::new(&safe_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(to_wide_null);

    unsafe {
        let mut ofn: win_ffi::OPENFILENAMEW = std::mem::zeroed();
        ofn.l_struct_size = std::mem::size_of::<win_ffi::OPENFILENAMEW>() as u32;
        ofn.hwnd_owner = hwnd_owner as *mut std::ffi::c_void;
        ofn.lpstr_filter = filter.as_ptr();
        ofn.n_filter_index = 1;
        ofn.lpstr_file = file_buf.as_mut_ptr();
        ofn.n_max_file = file_buf.len() as u32;
        ofn.lpstr_title = title.as_ptr();
        ofn.flags =
            win_ffi::OFN_OVERWRITEPROMPT | win_ffi::OFN_PATHMUSTEXIST | win_ffi::OFN_NOCHANGEDIR;
        if let Some(ref ext) = ext_opt {
            ofn.lpstr_def_ext = ext.as_ptr();
        }
        let ok = win_ffi::GetSaveFileNameW(&mut ofn);
        if ok == 0 {
            return Ok(None);
        }
        let path = from_wide_buf(&file_buf);
        if path.trim().is_empty() {
            Ok(None)
        } else {
            Ok(Some(path))
        }
    }
}

#[cfg(target_os = "windows")]
pub fn pick_save_folder(hwnd_owner: isize) -> Result<Option<String>, String> {
    let title = to_wide_null("Choose folder to save all attachments");
    let mut display_buf = vec![0u16; 260];
    let mut path_buf = vec![0u16; 1024];

    unsafe {
        let hr = win_ffi::CoInitializeEx(std::ptr::null_mut(), win_ffi::COINIT_APARTMENTTHREADED);
        let should_uninit = hr >= 0;
        let mut bi: win_ffi::BROWSEINFOW = std::mem::zeroed();
        bi.hwnd_owner = hwnd_owner as *mut std::ffi::c_void;
        bi.psz_display_name = display_buf.as_mut_ptr();
        bi.lpsz_title = title.as_ptr();
        bi.ul_flags = win_ffi::BIF_RETURNONLYFSDIRS | win_ffi::BIF_NEWDIALOGSTYLE;

        let pidl = win_ffi::SHBrowseForFolderW(&mut bi);
        let result = if pidl.is_null() {
            Ok(None)
        } else {
            let ok = win_ffi::SHGetPathFromIDListW(pidl, path_buf.as_mut_ptr());
            win_ffi::CoTaskMemFree(pidl);
            if ok == 0 {
                Ok(None)
            } else {
                let path = from_wide_buf(&path_buf);
                if path.trim().is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(path))
                }
            }
        };
        if should_uninit {
            win_ffi::CoUninitialize();
        }
        result
    }
}

#[cfg(target_os = "windows")]
pub fn save_bytes_to_path(path: &str, data_base64: &str) -> Result<String, String> {
    if path.trim().is_empty() || path.contains('\0') {
        return Err("Invalid destination path.".to_string());
    }
    let dest = PathBuf::from(path);
    if !dest.is_absolute() {
        return Err("Destination path must be absolute.".to_string());
    }
    let bytes = decode_base64(data_base64)?;
    if bytes.is_empty() || bytes.len() > MAX_SAVE_BYTES {
        return Err("File size is outside allowed download limits.".to_string());
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            eprintln!("[NexusDownloads] create_dir_all failed: {e}");
            "Could not create destination folder.".to_string()
        })?;
    }
    std::fs::write(&dest, &bytes).map_err(|e| {
        eprintln!("[NexusDownloads] write failed: {e}");
        "Could not save file. Check permissions and free space.".to_string()
    })?;
    Ok(dest.to_string_lossy().to_string())
}

#[cfg(target_os = "windows")]
pub fn save_bytes_in_folder(
    folder: &str,
    file_name: &str,
    data_base64: &str,
) -> Result<String, String> {
    if folder.trim().is_empty() || folder.contains('\0') {
        return Err("Invalid folder path.".to_string());
    }
    let dir = PathBuf::from(folder);
    if !dir.is_absolute() {
        return Err("Folder path must be absolute.".to_string());
    }
    std::fs::create_dir_all(&dir).map_err(|e| {
        eprintln!("[NexusDownloads] folder access failed: {e}");
        "Could not access selected folder.".to_string()
    })?;
    let bytes = decode_base64(data_base64)?;
    if bytes.is_empty() || bytes.len() > MAX_SAVE_BYTES {
        return Err("File size is outside allowed download limits.".to_string());
    }
    let dest = create_unique_file_and_write(&dir, file_name, &bytes)?;
    Ok(dest.to_string_lossy().to_string())
}

#[cfg(target_os = "windows")]
pub fn open_downloaded_file(path: &str) -> Result<(), String> {
    let dest = PathBuf::from(path);
    if !dest.exists() || !dest.is_file() {
        return Err("File no longer exists at that location.".to_string());
    }
    if is_blocked_open_extension(&dest) {
        let _ = reveal_in_folder(path);
        return Err(
            "Executable or script files cannot be opened directly. Review it in Explorer."
                .to_string(),
        );
    }
    let op = to_wide_null("open");
    let file = to_wide_null(&dest.to_string_lossy());
    unsafe {
        let rc = win_ffi::ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            win_ffi::SW_SHOWNORMAL,
        );
        if rc <= 32 {
            return Err("Windows could not open this file.".to_string());
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
pub fn reveal_in_folder(path: &str) -> Result<(), String> {
    let dest = PathBuf::from(path);
    if dest.exists() {
        Command::new("explorer.exe")
            .arg(format!("/select,{}", dest.to_string_lossy()))
            .spawn()
            .map_err(|e| {
                eprintln!("[NexusDownloads] reveal failed: {e}");
                "Could not open folder.".to_string()
            })?;
        return Ok(());
    }
    if let Some(parent) = dest.parent() {
        if parent.exists() {
            Command::new("explorer.exe")
                .arg(parent)
                .spawn()
                .map_err(|e| {
                    eprintln!("[NexusDownloads] reveal parent failed: {e}");
                    "Could not open folder.".to_string()
                })?;
            return Ok(());
        }
    }
    Err("Folder no longer exists.".to_string())
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;

    #[test]
    fn sanitize_strips_separators_and_dots() {
        assert_eq!(sanitize_filename("..my/bad:file*.png"), "my_bad_file_.png");
        assert_eq!(sanitize_filename("   "), "nexus_download");
        assert_eq!(sanitize_filename("CON"), "_CON");
        assert_eq!(sanitize_filename("con.png"), "_con.png");
        assert_eq!(sanitize_filename("LPT1.tar.gz"), "_LPT1.tar.gz");
        assert_eq!(sanitize_filename("nul.txt"), "_nul.txt");
    }

    #[test]
    fn blocks_dangerous_extensions() {
        assert!(is_blocked_open_extension(Path::new("invoice.pdf.exe")));
        assert!(is_blocked_open_extension(Path::new("run.BAT")));
        assert!(is_blocked_open_extension(Path::new("script.ps1")));
        assert!(is_blocked_open_extension(Path::new("help.chm")));
        assert!(is_blocked_open_extension(Path::new("link.url")));
        assert!(is_blocked_open_extension(Path::new("app.application")));
        assert!(is_blocked_open_extension(Path::new("snap.msc")));
        assert!(is_blocked_open_extension(Path::new("widget.gadget")));
        assert!(is_blocked_open_extension(Path::new("fix.diagcab")));
        assert!(!is_blocked_open_extension(Path::new("photo.png")));
        assert!(!is_blocked_open_extension(Path::new("notes.pdf")));
    }

    #[test]
    fn create_unique_file_avoids_overwrite() {
        let dir = std::env::temp_dir().join(format!("nexus_dl_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p1 = create_unique_file_and_write(&dir, "note.txt", b"first").unwrap();
        let p2 = create_unique_file_and_write(&dir, "note.txt", b"second").unwrap();
        assert_ne!(p1, p2);
        assert_eq!(std::fs::read(&p1).unwrap(), b"first");
        assert_eq!(std::fs::read(&p2).unwrap(), b"second");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decode_base64_valid_and_caps() {
        assert_eq!(decode_base64("aGVsbG8=").unwrap(), b"hello");
        assert!(decode_base64("!!!").is_err());
        let huge = "A".repeat(MAX_BASE64_LEN + 1);
        assert!(decode_base64(&huge).is_err());
    }
}
