#[cfg(target_os = "windows")]
use std::collections::{HashSet, VecDeque};
#[cfg(target_os = "windows")]
use std::fs::{self, OpenOptions};
#[cfg(target_os = "windows")]
use std::io::Write;
#[cfg(target_os = "windows")]
use std::os::windows::fs::MetadataExt;
#[cfg(target_os = "windows")]
use std::path::{Component, Path, PathBuf};
#[cfg(target_os = "windows")]
use std::process::Command;
#[cfg(target_os = "windows")]
use std::sync::{Mutex, OnceLock};

#[cfg(target_os = "windows")]
const MAX_SAVE_BYTES: usize = 12 * 1024 * 1024;
#[cfg(target_os = "windows")]
const MAX_BASE64_LEN: usize = 17_000_000;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
// Cloud-placeholder allowlist (OneDrive / Storage Sync / Cloud Files API).
// Everything else (symlinks, mount points, junctions, AppExecLinks, custom tags) is blocked.
#[cfg(target_os = "windows")]
const IO_REPARSE_TAG_STORAGE_SYNC: u32 = 0x8000_0015;
#[cfg(target_os = "windows")]
const IO_REPARSE_TAG_ONEDRIVE: u32 = 0x8000_0021;
#[cfg(target_os = "windows")]
const IO_REPARSE_TAG_CLOUD_MASK: u32 = 0x9000_001A;
#[cfg(target_os = "windows")]
const MAX_RECORDED_DOWNLOADS: usize = 200;

#[cfg(target_os = "windows")]
struct DownloadAllowlists {
    pending_save_paths: HashSet<PathBuf>,
    allowed_folders: HashSet<PathBuf>,
    recorded_files: VecDeque<PathBuf>,
    loaded_from_disk: bool,
}

#[cfg(target_os = "windows")]
fn allowlists() -> &'static Mutex<DownloadAllowlists> {
    static STATE: OnceLock<Mutex<DownloadAllowlists>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(DownloadAllowlists {
            pending_save_paths: HashSet::new(),
            allowed_folders: HashSet::new(),
            recorded_files: VecDeque::new(),
            loaded_from_disk: false,
        })
    })
}

#[cfg(target_os = "windows")]
fn nexus_state_dir() -> Option<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from)?;
    let dir = base.join("Nexus");
    let _ = fs::create_dir_all(&dir);
    Some(dir)
}

#[cfg(target_os = "windows")]
fn normalize_key(path: &Path) -> PathBuf {
    PathBuf::from(path.to_string_lossy().to_lowercase())
}

#[cfg(target_os = "windows")]
fn ensure_allowlists_loaded(state: &mut DownloadAllowlists) {
    if state.loaded_from_disk {
        return;
    }
    state.loaded_from_disk = true;
    let Some(dir) = nexus_state_dir() else {
        return;
    };
    if let Ok(raw) = fs::read_to_string(dir.join("allowed_download_folders.txt")) {
        for line in raw.lines() {
            let trimmed = line.trim();
            if !trimmed.is_empty() && validate_local_abs_path(trimmed).is_ok() {
                state.allowed_folders.insert(normalize_key(Path::new(trimmed)));
            }
        }
    }
    if let Ok(raw) = fs::read_to_string(dir.join("download_history_paths.txt")) {
        for line in raw.lines().take(MAX_RECORDED_DOWNLOADS) {
            let trimmed = line.trim();
            if !trimmed.is_empty() && validate_local_abs_path(trimmed).is_ok() {
                state.recorded_files.push_back(normalize_key(Path::new(trimmed)));
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn persist_allowed_folders(state: &DownloadAllowlists) {
    let Some(dir) = nexus_state_dir() else {
        return;
    };
    let mut lines: Vec<String> = state
        .allowed_folders
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    lines.sort();
    let target = dir.join("allowed_download_folders.txt");
    let tmp = dir.join(format!("allowed_download_folders.{}.tmp", std::process::id()));
    if fs::write(&tmp, lines.join("\n")).is_ok() {
        if fs::rename(&tmp, &target).is_err() {
            let _ = fs::remove_file(&tmp);
        }
    } else {
        let _ = fs::remove_file(&tmp);
    }
}

#[cfg(target_os = "windows")]
fn persist_recorded_files(state: &DownloadAllowlists) {
    let Some(dir) = nexus_state_dir() else {
        return;
    };
    let lines: Vec<String> = state
        .recorded_files
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    let _ = fs::write(dir.join("download_history_paths.txt"), lines.join("\n"));
}

#[cfg(target_os = "windows")]
fn record_downloaded_path(path: &Path) {
    let Ok(mut state) = allowlists().lock() else {
        return;
    };
    ensure_allowlists_loaded(&mut state);
    let key = normalize_key(path);
    state.recorded_files.retain(|p| p != &key);
    state.recorded_files.push_front(key);
    while state.recorded_files.len() > MAX_RECORDED_DOWNLOADS {
        state.recorded_files.pop_back();
    }
    persist_recorded_files(&state);
}

#[cfg(target_os = "windows")]
fn windows_dir_exe(name: &str) -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join(name)
}

#[cfg(target_os = "windows")]
fn is_unc_or_device_path(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.starts_with("\\\\")
        || trimmed.starts_with("//")
        || trimmed.starts_with("/\\")
        || trimmed.starts_with("\\/")
    {
        return true;
    }
    // Reject colons anywhere except Windows drive letter position (e.g. `C:\...`),
    // blocking NTFS Alternate Data Streams (`file.txt:stream`) and device prefixes.
    let bytes = trimmed.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if b == b':' && !(idx == 1 && bytes[0].is_ascii_alphabetic()) {
            return true;
        }
    }
    false
}

#[cfg(target_os = "windows")]
fn validate_local_abs_path(raw: &str) -> Result<PathBuf, String> {
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err("Invalid file path.".to_string());
    }
    if is_unc_or_device_path(raw) {
        return Err("Network and alternate stream paths are not allowed.".to_string());
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err("Destination path must be absolute.".to_string());
    }
    for comp in path.components() {
        match comp {
            Component::ParentDir => {
                return Err("Parent traversal segments are not allowed.".to_string());
            }
            Component::Prefix(p) => {
                if !matches!(p.kind(), std::path::Prefix::Disk(_)) {
                    return Err("Network and device paths are not allowed.".to_string());
                }
            }
            _ => {}
        }
    }
    Ok(path)
}

#[cfg(target_os = "windows")]
fn get_reparse_tag(path: &Path) -> Option<u32> {
    if path.parent().is_none() {
        return None;
    }
    let raw_str = path.to_string_lossy();
    let trimmed = raw_str.trim_end_matches(['\\', '/']);
    if trimmed.is_empty() {
        return None;
    }
    let query_path = if trimmed.len() >= 248 && !trimmed.starts_with(r"\\?\") {
        format!(r"\\?\{trimmed}")
    } else {
        trimmed.to_string()
    };
    let wide = to_wide_null(&query_path);
    unsafe {
        let mut data: win_ffi::WIN32_FIND_DATAW = std::mem::zeroed();
        let handle = win_ffi::FindFirstFileW(wide.as_ptr(), &mut data);
        if handle == win_ffi::INVALID_HANDLE_VALUE {
            return None;
        }
        let _ = win_ffi::FindClose(handle);
        if (data.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            Some(data.dw_reserved0)
        } else {
            None
        }
    }
}

#[cfg(target_os = "windows")]
fn is_allowed_cloud_reparse_tag(tag: u32) -> bool {
    tag == IO_REPARSE_TAG_STORAGE_SYNC
        || tag == IO_REPARSE_TAG_ONEDRIVE
        || (tag & !0x0000_F000) == IO_REPARSE_TAG_CLOUD_MASK
}

#[cfg(target_os = "windows")]
fn has_reparse_point_in_chain(path: &Path) -> bool {
    let mut cur = Some(path);
    while let Some(p) = cur {
        let is_leaf = p == path;
        match fs::symlink_metadata(p) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return true;
                }
                if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    // Allowlist only known Windows OneDrive / cloud-placeholder tags so Known
                    // Folder Move works while symlinks, junctions, and unknown tags are blocked.
                    match get_reparse_tag(p) {
                        Some(tag) if is_allowed_cloud_reparse_tag(tag) => {}
                        _ => return true,
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) if !is_leaf && e.kind() == std::io::ErrorKind::PermissionDenied => {}
            Err(_) => return true,
        }
        cur = p.parent();
    }
    false
}

#[cfg(target_os = "windows")]
fn normalized_extension(path: &Path) -> Option<String> {
    let raw = path.file_name()?.to_str()?;
    // Strip NTFS ADS suffix (if any ever slipped through) and trailing dots/spaces
    // that Windows ShellExecuteW silently trims during resolution.
    let no_ads = raw.split(':').next().unwrap_or(raw);
    let trimmed = no_ads.trim_end_matches(['.', ' ']);
    let (_, ext) = trimmed.rsplit_once('.')?;
    let clean = ext.trim_end_matches(['.', ' ']).to_ascii_lowercase();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

#[cfg(target_os = "windows")]
fn is_blocked_open_extension(path: &Path) -> bool {
    if path
        .to_string_lossy()
        .as_bytes()
        .iter()
        .enumerate()
        .any(|(idx, &b)| {
            b == b':'
                && !(idx == 1
                    && path
                        .to_string_lossy()
                        .as_bytes()
                        .first()
                        .is_some_and(|c| c.is_ascii_alphabetic()))
        })
    {
        return true;
    }
    if let Some(fname) = path.file_name() {
        if fname.to_str().is_none() {
            return true;
        }
    }
    let ext = match normalized_extension(path) {
        Some(e) => e,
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
            | "ps2"
            | "psm1"
            | "psd1"
            | "ps1xml"
            | "psc1"
            | "cdxml"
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
            | "sys"
            | "jar"
            | "py"
            | "pyw"
            | "appx"
            | "appxbundle"
            | "appinstaller"
            | "msix"
            | "msixbundle"
            | "pif"
            | "scf"
            | "chm"
            | "url"
            | "application"
            | "msc"
            | "gadget"
            | "diagcab"
            | "iso"
            | "img"
            | "vhd"
            | "vhdx"
            | "inf"
            | "sct"
            | "wsc"
            | "xbap"
            | "jnlp"
            | "library-ms"
            | "search-ms"
            | "settingcontent-ms"
            | "website"
            | "docm"
            | "xlsm"
            | "pptm"
            | "dotm"
            | "xltm"
            | "potm"
            | "xlam"
            | "ppam"
            | "sldm"
            | "html"
            | "htm"
            | "xhtml"
            | "xht"
            | "svg"
            | "svgz"
            | "xsl"
            | "xslt"
            | "mht"
            | "mhtml"
            | "rdp"
            | "pyz"
            | "pyzw"
            | "xll"
            | "msh"
            | "msh1"
            | "msh2"
            | "mshxml"
            | "psc2"
            | "theme"
            | "themepack"
            | "deskthemepack"
            | "diagpkg"
            | "ocx"
            | "appref-ms"
            | "searchconnector-ms"
            | "wll"
            | "xla"
            | "ppa"
            | "one"
            | "onepkg"
            | "accdb"
            | "accdr"
            | "mde"
            | "mda"
            | "vb"
            | "ws"
            | "msu"
            | "pyc"
            | "shs"
            | "shb"
            | "iqy"
            | "slk"
            | "hlp"
            | "mdb"
            | "accde"
            | "ade"
            | "adp"
    )
}

#[cfg(target_os = "windows")]
fn is_bidi_or_format_char(c: char) -> bool {
    matches!(
        c,
        '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2069}'
            | '\u{FEFF}'
    )
}

#[cfg(target_os = "windows")]
fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    if input.len() > MAX_BASE64_LEN {
        return Err("File exceeds allowed download size limit.".to_string());
    }
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if clean.is_empty() || clean.len() % 4 != 0 {
        return Err("File data could not be decoded.".to_string());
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
    for (idx, chunk) in clean.chunks_exact(4).enumerate() {
        let is_last = idx == (clean.len() / 4) - 1;
        let a = val(chunk[0]).ok_or_else(|| "File data could not be decoded.".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "File data could not be decoded.".to_string())?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2]).ok_or_else(|| "File data could not be decoded.".to_string())?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d =
                    val(chunk[3]).ok_or_else(|| "File data could not be decoded.".to_string())?;
                out.push((c << 6) | d);
            } else if !is_last || (c & 0x03) != 0 {
                return Err("File data could not be decoded.".to_string());
            }
        } else if !is_last || chunk[3] != b'=' || (b & 0x0F) != 0 {
            return Err("File data could not be decoded.".to_string());
        }
    }
    Ok(out)
}

#[cfg(target_os = "windows")]
fn is_windows_reserved_name(name: &str) -> bool {
    let base: String = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches([' ', '.'])
        .chars()
        .map(|c| match c {
            '\u{00B9}' => '1',
            '\u{00B2}' => '2',
            '\u{00B3}' => '3',
            _ => c.to_ascii_uppercase(),
        })
        .collect();
    matches!(
        base.as_str(),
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

#[cfg(target_os = "windows")]
fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .filter(|c| !is_bidi_or_format_char(*c))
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
    } else if trimmed.chars().count() > 120 {
        // Preserve the final file extension when truncating so "a...a.exe.pdf" never becomes ".exe".
        let mut s = if let Some((stem, ext)) = trimmed.rsplit_once('.') {
            let ext_len = ext.chars().count();
            if !stem.is_empty() && ext_len > 0 && ext_len <= 24 {
                let keep_stem = 120usize.saturating_sub(ext_len + 1);
                let mut stem_part: String = stem.chars().take(keep_stem).collect();
                while stem_part.ends_with('.') || stem_part.ends_with(' ') {
                    stem_part.pop();
                }
                if stem_part.is_empty() {
                    format!("nexus_download.{ext}")
                } else {
                    format!("{stem_part}.{ext}")
                }
            } else {
                trimmed.chars().take(120).collect()
            }
        } else {
            trimmed.chars().take(120).collect()
        };
        while s.ends_with('.') || s.ends_with(' ') {
            s.pop();
        }
        if s.is_empty() {
            "nexus_download".to_string()
        } else {
            s
        }
    } else {
        trimmed.to_string()
    };
    if is_windows_reserved_name(&base) {
        let candidate = if let Some((stem, ext)) = base.rsplit_once('.') {
            if !ext.is_empty() && ext.len() + 2 < 120 {
                let max_stem = 120 - ext.len() - 2; // '_' + '.' + ext
                let trimmed_stem: String = stem.chars().take(max_stem).collect();
                format!("_{trimmed_stem}.{ext}")
            } else {
                format!("_{base}").chars().take(120).collect()
            }
        } else {
            format!("_{base}").chars().take(120).collect()
        };
        let mut s = candidate;
        while s.ends_with('.') || s.ends_with(' ') {
            s.pop();
        }
        s
    } else {
        base
    }
}

#[cfg(target_os = "windows")]
fn write_mark_of_the_web(path: &Path) {
    // Mark downloaded attachments as coming from the Internet zone (ZoneId=3)
    // so SmartScreen and Office Protected View treat them safely.
    let raw = path.to_string_lossy();
    let ads_path = if raw.len() > 240 && !raw.starts_with(r"\\?\") {
        format!(r"\\?\{raw}:Zone.Identifier")
    } else {
        format!("{raw}:Zone.Identifier")
    };
    if let Err(e) = fs::write(&ads_path, "[ZoneTransfer]\r\nZoneId=3\r\n") {
        eprintln!("[NexusDownloads] Mark-of-the-Web skipped: {e}");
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
                    let _ = fs::remove_file(&candidate);
                    eprintln!("[NexusDownloads] write failed: {e}");
                    return Err(
                        "Could not save file. Check permissions and free space.".to_string(),
                    );
                }
                drop(file);
                write_mark_of_the_web(&candidate);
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
    try_create(fallback)?.ok_or_else(|| "Could not choose a unique file name.".to_string())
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

    #[repr(C)]
    pub struct WIN32_FIND_DATAW {
        pub dw_file_attributes: u32,
        pub ft_creation_time: [u32; 2],
        pub ft_last_access_time: [u32; 2],
        pub ft_last_write_time: [u32; 2],
        pub n_file_size_high: u32,
        pub n_file_size_low: u32,
        pub dw_reserved0: u32,
        pub dw_reserved1: u32,
        pub c_file_name: [u16; 260],
        pub c_alternate_file_name: [u16; 14],
    }

    pub const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;
    pub const OFN_OVERWRITEPROMPT: u32 = 0x0000_0002;
    pub const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    pub const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
    pub const OFN_NODEREFERENCELINKS: u32 = 0x0010_0000;
    pub const OFN_DONTADDTORECENT: u32 = 0x0200_0000;
    pub const BIF_RETURNONLYFSDIRS: u32 = 0x0000_0001;
    pub const BIF_NEWDIALOGSTYLE: u32 = 0x0000_0040;
    pub const SW_SHOWNORMAL: i32 = 1;
    pub const COINIT_APARTMENTTHREADED: u32 = 0x2;

    #[link(name = "kernel32")]
    extern "system" {
        pub fn FindFirstFileW(
            lp_file_name: *const u16,
            lp_find_file_data: *mut WIN32_FIND_DATAW,
        ) -> *mut c_void;
        pub fn FindClose(h_find_file: *mut c_void) -> i32;
    }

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
struct CoUninitGuard(bool);

#[cfg(target_os = "windows")]
impl Drop for CoUninitGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                win_ffi::CoUninitialize();
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub fn pick_save_path(default_name: &str, _hwnd_owner: isize) -> Result<Option<String>, String> {
    let safe_name = sanitize_filename(default_name);
    // Run GetSaveFileNameW on a dedicated STA thread so it never collides with MTA Tokio workers.
    let handle = std::thread::spawn(move || -> Result<Option<String>, String> {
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
            let hr =
                win_ffi::CoInitializeEx(std::ptr::null_mut(), win_ffi::COINIT_APARTMENTTHREADED);
            let _com_guard = CoUninitGuard(hr >= 0);
            let mut ofn: win_ffi::OPENFILENAMEW = std::mem::zeroed();
            ofn.l_struct_size = std::mem::size_of::<win_ffi::OPENFILENAMEW>() as u32;
            // Use NULL owner across threads to avoid cross-thread Win32 owner-window deadlocks.
            ofn.hwnd_owner = std::ptr::null_mut();
            ofn.lpstr_filter = filter.as_ptr();
            ofn.n_filter_index = 1;
            ofn.lpstr_file = file_buf.as_mut_ptr();
            ofn.n_max_file = file_buf.len() as u32;
            ofn.lpstr_title = title.as_ptr();
            ofn.flags = win_ffi::OFN_OVERWRITEPROMPT
                | win_ffi::OFN_PATHMUSTEXIST
                | win_ffi::OFN_NOCHANGEDIR
                | win_ffi::OFN_NODEREFERENCELINKS
                | win_ffi::OFN_DONTADDTORECENT;
            if let Some(ref ext) = ext_opt {
                ofn.lpstr_def_ext = ext.as_ptr();
            }
            let ok = win_ffi::GetSaveFileNameW(&mut ofn);
            if ok == 0 {
                Ok(None)
            } else {
                let path = from_wide_buf(&file_buf);
                if path.trim().is_empty() {
                    Ok(None)
                } else {
                    let validated = validate_local_abs_path(&path)?;
                    if has_reparse_point_in_chain(&validated) {
                        return Err("Saving through links or junctions is not allowed.".to_string());
                    }
                    if let Ok(mut state) = allowlists().lock() {
                        ensure_allowlists_loaded(&mut state);
                        state.pending_save_paths.insert(normalize_key(&validated));
                    }
                    Ok(Some(validated.to_string_lossy().to_string()))
                }
            }
        }
    });
    handle
        .join()
        .map_err(|_| "Could not open save dialog. Please try again.".to_string())?
}

#[cfg(target_os = "windows")]
pub fn pick_save_folder(_hwnd_owner: isize) -> Result<Option<String>, String> {
    // Run SHBrowseForFolderW on a dedicated STA thread so it never collides with
    // MTA-initialized Tokio worker threads.
    let handle = std::thread::spawn(move || -> Result<Option<String>, String> {
        let title = to_wide_null("Choose folder to save all attachments");
        let mut display_buf = vec![0u16; 260];
        let mut path_buf = vec![0u16; 1024];

        unsafe {
            let hr =
                win_ffi::CoInitializeEx(std::ptr::null_mut(), win_ffi::COINIT_APARTMENTTHREADED);
            let _com_guard = CoUninitGuard(hr >= 0);
            let mut bi: win_ffi::BROWSEINFOW = std::mem::zeroed();
            bi.hwnd_owner = std::ptr::null_mut();
            bi.psz_display_name = display_buf.as_mut_ptr();
            bi.lpsz_title = title.as_ptr();
            bi.ul_flags = win_ffi::BIF_RETURNONLYFSDIRS | win_ffi::BIF_NEWDIALOGSTYLE;

            let pidl = win_ffi::SHBrowseForFolderW(&mut bi);
            if pidl.is_null() {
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
                        let validated = validate_local_abs_path(&path)?;
                        if has_reparse_point_in_chain(&validated) {
                            return Err(
                                "Saving through links or junctions is not allowed.".to_string(),
                            );
                        }
                        if let Ok(mut state) = allowlists().lock() {
                            ensure_allowlists_loaded(&mut state);
                            state.allowed_folders.insert(normalize_key(&validated));
                            persist_allowed_folders(&state);
                        }
                        Ok(Some(validated.to_string_lossy().to_string()))
                    }
                }
            }
        }
    });
    handle
        .join()
        .map_err(|_| "Could not open folder picker. Please try again.".to_string())?
}

#[cfg(target_os = "windows")]
pub fn save_bytes_to_path(path: &str, data_base64: &str) -> Result<String, String> {
    let dest = validate_local_abs_path(path)?;
    if has_reparse_point_in_chain(&dest) {
        return Err("Saving through links or junctions is not allowed.".to_string());
    }
    let key = normalize_key(&dest);
    let permitted = {
        let Ok(mut state) = allowlists().lock() else {
            return Err("Could not verify save destination.".to_string());
        };
        ensure_allowlists_loaded(&mut state);
        state.pending_save_paths.remove(&key)
    };
    if !permitted {
        return Err("Please choose a save location using the Save dialog.".to_string());
    }
    let restore_permit = || {
        if let Ok(mut state) = allowlists().lock() {
            state.pending_save_paths.insert(key.clone());
        }
    };
    if let Ok(exe) = std::env::current_exe() {
        if normalize_key(&exe) == key {
            return Err("Cannot overwrite the running Nexus executable.".to_string());
        }
    }
    let bytes = match decode_base64(data_base64) {
        Ok(b) => b,
        Err(e) => {
            restore_permit();
            return Err(e);
        }
    };
    if bytes.is_empty() || bytes.len() > MAX_SAVE_BYTES {
        restore_permit();
        return Err("File size is outside allowed download limits.".to_string());
    }
    if let Some(parent) = dest.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            restore_permit();
            eprintln!("[NexusDownloads] create_dir_all failed: {e}");
            return Err("Could not create destination folder.".to_string());
        }
    }
    if has_reparse_point_in_chain(&dest) {
        return Err("Saving through links or junctions is not allowed.".to_string());
    }
    if let Err(e) = fs::write(&dest, &bytes) {
        restore_permit();
        eprintln!("[NexusDownloads] write failed: {e}");
        return Err("Could not save file. Check permissions and free space.".to_string());
    }
    write_mark_of_the_web(&dest);
    record_downloaded_path(&dest);
    Ok(dest.to_string_lossy().to_string())
}

#[cfg(target_os = "windows")]
pub fn save_bytes_in_folder(
    folder: &str,
    file_name: &str,
    data_base64: &str,
) -> Result<String, String> {
    let dir = validate_local_abs_path(folder)?;
    if has_reparse_point_in_chain(&dir) {
        return Err("Saving through links or junctions is not allowed.".to_string());
    }
    let key = normalize_key(&dir);
    let permitted = {
        let Ok(mut state) = allowlists().lock() else {
            return Err("Could not verify save folder.".to_string());
        };
        ensure_allowlists_loaded(&mut state);
        state.allowed_folders.contains(&key)
    };
    if !permitted {
        return Err("Please re-select your download folder in Settings.".to_string());
    }
    fs::create_dir_all(&dir).map_err(|e| {
        eprintln!("[NexusDownloads] folder access failed: {e}");
        "Could not access selected folder.".to_string()
    })?;
    let bytes = decode_base64(data_base64)?;
    if bytes.is_empty() || bytes.len() > MAX_SAVE_BYTES {
        return Err("File size is outside allowed download limits.".to_string());
    }
    if has_reparse_point_in_chain(&dir) {
        return Err("Saving through links or junctions is not allowed.".to_string());
    }
    let dest = create_unique_file_and_write(&dir, file_name, &bytes)?;
    record_downloaded_path(&dest);
    Ok(dest.to_string_lossy().to_string())
}

#[cfg(target_os = "windows")]
fn is_recorded_download(path: &Path) -> bool {
    let key = normalize_key(path);
    let Ok(mut state) = allowlists().lock() else {
        return false;
    };
    ensure_allowlists_loaded(&mut state);
    state.recorded_files.iter().any(|p| p == &key)
}

#[cfg(target_os = "windows")]
pub fn open_downloaded_file(path: &str) -> Result<(), String> {
    let dest = validate_local_abs_path(path)?;
    if !is_recorded_download(&dest) {
        return Err("Only files downloaded by Nexus can be opened here.".to_string());
    }
    if has_reparse_point_in_chain(&dest) {
        return Err("Opening links or junctions is not allowed.".to_string());
    }
    if !dest.exists() || !dest.is_file() {
        return Err("File no longer exists at that location.".to_string());
    }
    if is_blocked_open_extension(&dest) {
        let _ = reveal_in_folder(path);
        return Err(
            "Executable, script, or web files cannot be opened directly. Review it in Explorer."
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
    let dest = validate_local_abs_path(path)?;
    if !is_recorded_download(&dest) {
        return Err("Only folders for files downloaded by Nexus can be opened here.".to_string());
    }
    if has_reparse_point_in_chain(&dest) {
        return Err("Opening links or junctions is not allowed.".to_string());
    }
    let explorer = windows_dir_exe("explorer.exe");
    let dest_str = dest.to_string_lossy();
    // Explorer's `/select,<path>` mishandles commas; fall back to opening the parent directory.
    if dest.exists() && !dest_str.contains(',') {
        Command::new(&explorer)
            .arg(format!("/select,{dest_str}"))
            .spawn()
            .map_err(|e| {
                eprintln!("[NexusDownloads] reveal failed: {e}");
                "Could not open folder.".to_string()
            })?;
        return Ok(());
    }
    if let Some(parent) = dest.parent() {
        if parent.exists() {
            Command::new(&explorer)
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
    fn sanitize_strips_separators_bidi_and_reserved() {
        assert_eq!(sanitize_filename("..my/bad:file*.png"), "my_bad_file_.png");
        assert_eq!(sanitize_filename("   "), "nexus_download");
        assert_eq!(sanitize_filename("CON"), "_CON");
        assert_eq!(sanitize_filename("CONIN$"), "_CONIN$");
        assert_eq!(sanitize_filename("CLOCK$.txt"), "_CLOCK$.txt");
        assert_eq!(sanitize_filename("con.png"), "_con.png");
        assert_eq!(sanitize_filename("LPT1.tar.gz"), "_LPT1.tar.gz");
        assert_eq!(sanitize_filename("nul.txt"), "_nul.txt");
        assert_eq!(sanitize_filename("COM\u{00B9}.txt"), "_COM\u{00B9}.txt");
        assert_eq!(sanitize_filename("invoice\u{202E}fdp.bat"), "invoicefdp.bat");
        let long_trick = format!("{}.exe.pdf", "a".repeat(116));
        let sanitized = sanitize_filename(&long_trick);
        assert!(sanitized.ends_with(".pdf"), "expected .pdf extension preserved, got {sanitized}");
        assert!(sanitized.chars().count() <= 120);
    }

    #[test]
    fn blocks_dangerous_extensions_and_bypasses() {
        assert!(is_blocked_open_extension(Path::new("invoice.pdf.exe")));
        assert!(is_blocked_open_extension(Path::new("foo.exe.")));
        assert!(is_blocked_open_extension(Path::new("foo.bat   ")));
        assert!(is_blocked_open_extension(Path::new("C:\\tmp\\foo.cmd::$DATA")));
        assert!(is_blocked_open_extension(Path::new("run.BAT")));
        assert!(is_blocked_open_extension(Path::new("script.ps1")));
        assert!(is_blocked_open_extension(Path::new("tool.py")));
        assert!(is_blocked_open_extension(Path::new("page.html")));
        assert!(is_blocked_open_extension(Path::new("icon.svg")));
        assert!(is_blocked_open_extension(Path::new("sheet.xlsm")));
        assert!(is_blocked_open_extension(Path::new("disk.iso")));
        assert!(is_blocked_open_extension(Path::new("app.msixbundle")));
        assert!(is_blocked_open_extension(Path::new("help.chm")));
        assert!(is_blocked_open_extension(Path::new("link.url")));
        assert!(is_blocked_open_extension(Path::new("clickonce.appref-ms")));
        assert!(is_blocked_open_extension(Path::new("addin.wll")));
        assert!(is_blocked_open_extension(Path::new("note.onepkg")));
        assert!(!is_blocked_open_extension(Path::new("C:\\tmp\\photo.png")));
        assert!(!is_blocked_open_extension(Path::new("C:\\tmp\\notes.pdf")));
    }

    #[test]
    fn rejects_unc_ads_and_traversal_paths() {
        assert!(validate_local_abs_path("\\\\evil\\share\\a.txt").is_err());
        assert!(validate_local_abs_path("C:\\tmp\\a.txt:evil").is_err());
        assert!(validate_local_abs_path("C:\\tmp\\..\\a.txt").is_err());
        assert!(validate_local_abs_path("relative\\a.txt").is_err());
        assert!(validate_local_abs_path("C:\\tmp\\ok.txt").is_ok());
    }

    #[test]
    fn create_unique_file_avoids_overwrite() {
        let dir = std::env::temp_dir().join(format!("nexus_dl_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let p1 = create_unique_file_and_write(&dir, "note.txt", b"first").unwrap();
        let p2 = create_unique_file_and_write(&dir, "note.txt", b"second").unwrap();
        assert_ne!(p1, p2);
        assert_eq!(fs::read(&p1).unwrap(), b"first");
        assert_eq!(fs::read(&p2).unwrap(), b"second");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn decode_base64_valid_strict_and_caps() {
        assert_eq!(decode_base64("aGVsbG8=").unwrap(), b"hello");
        assert!(decode_base64("aGVsbG8=junk").is_err());
        assert!(decode_base64("aGVsbG8").is_err());
        assert!(decode_base64("!!!").is_err());
        let huge = "A".repeat(MAX_BASE64_LEN + 1);
        assert!(decode_base64(&huge).is_err());
    }
}
