use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;
use zip::write::SimpleFileOptions;
use zip::{ZipArchive, ZipWriter};

use crate::config::{resolve_real_path, AppState};
use crate::plugin_registry::load_json_file;
use crate::plugin_source::source_index;
use crate::security::is_valid_desktop_token_header;

pub const MAX_FILES: usize = 10_000;
pub const MAX_EXPANDED: u64 = 1024 * 1024 * 1024;
pub const MAX_INSTALL_FILES: usize = 100_000;
pub const MAX_INSTALL_EXPANDED: u64 = 128 * 1024 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct InspectedEntry {
    pub archive_index: usize,
    pub normalized_name: String,
    pub is_dir: bool,
    pub unix_mode: u32,
    pub size: u64,
}

static RE_PLUGIN_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$").unwrap());
static RE_WIN_RESERVED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)").unwrap());
static RE_UPLOAD_SEMVER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$")
        .unwrap()
});

pub fn valid_plugin_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 128 || value.ends_with('.') {
        return false;
    }
    RE_PLUGIN_ID.is_match(value) && !RE_WIN_RESERVED.is_match(value)
}

#[cfg(windows)]
fn available_disk_space(path: &Path) -> u64 {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut free_bytes_available: u64 = 0;
    let mut total_bytes: u64 = 0;
    let mut total_free: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_bytes_available,
            &mut total_bytes,
            &mut total_free,
        )
    };
    if ok != 0 {
        free_bytes_available
    } else {
        u64::MAX
    }
}

#[cfg(not(windows))]
fn available_disk_space(_path: &Path) -> u64 {
    u64::MAX
}

pub fn inspect_archive(
    archive: &mut ZipArchive<File>,
    max_expanded: u64,
    max_files: usize,
) -> Result<(Value, String, Vec<InspectedEntry>), String> {
    if archive.len() > max_files {
        return Err("压缩包文件数量超过限制".to_string());
    }
    let res_re = &*RE_WIN_RESERVED;
    let mut entries = Vec::with_capacity(archive.len());
    let mut seen = HashSet::new();
    let mut total = 0u64;

    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let orig = entry.name().to_string();
        let unix_mode = entry.unix_mode().unwrap_or(0);
        let fmt = unix_mode & 0o170000;
        let is_symlink = fmt == 0o120000;
        let valid_fmt = fmt == 0 || fmt == 0o100000 || fmt == 0o040000;
        let size = entry.size();
        let encrypted = entry.encrypted();
        drop(entry);

        let mut filename = orig.replace('\\', "/");
        while let Some(rest) = filename.strip_prefix("./") {
            filename = rest.to_string();
        }
        if filename.is_empty() && (orig.ends_with('/') || orig.ends_with('\\')) {
            if (fmt != 0 && fmt != 0o040000) || size != 0 {
                return Err("压缩包不允许符号链接或特殊文件".to_string());
            }
            continue;
        }
        let is_dir = filename.ends_with('/') || orig.ends_with('/') || orig.ends_with('\\');
        let trimmed = filename.trim_end_matches('/');
        let parts: Vec<&str> = trimmed.split('/').collect();
        let bad_part = trimmed.is_empty()
            || trimmed.starts_with('/')
            || parts.iter().any(|p| {
                p.is_empty()
                    || *p == "."
                    || *p == ".."
                    || p.ends_with(' ')
                    || p.ends_with('.')
                    || p.chars().any(|c| (c as u32) < 32 || "<>:\"|?*".contains(c))
                    || res_re.is_match(p)
            });
        if bad_part {
            return Err("压缩包包含不安全的路径".to_string());
        }

        let key = trimmed.nfc().collect::<String>().to_lowercase();
        if !seen.insert(key) {
            return Err("压缩包包含重复或大小写冲突的路径".to_string());
        }
        if is_symlink || !valid_fmt {
            return Err("压缩包不允许符号链接或特殊文件".to_string());
        }
        if encrypted {
            return Err("不支持加密压缩包".to_string());
        }
        total = total.saturating_add(size);
        if total > max_expanded {
            return Err("解压后大小超过限制".to_string());
        }

        entries.push(InspectedEntry {
            archive_index: i,
            normalized_name: filename,
            is_dir,
            unix_mode,
            size,
        });
    }

    let mut configs: Vec<&InspectedEntry> = entries
        .iter()
        .filter(|e| {
            !e.is_dir
                && e.normalized_name
                    .rsplit('/')
                    .next()
                    == Some("config.json")
        })
        .collect();
    if configs.is_empty() {
        return Err("无法在压缩包中找到 config.json".to_string());
    }
    let min_depth = configs
        .iter()
        .map(|e| e.normalized_name.split('/').count())
        .min()
        .unwrap_or(1);
    configs.retain(|e| e.normalized_name.split('/').count() == min_depth);
    if configs.len() != 1 {
        return Err("一次只能上传一个插件".to_string());
    }
    let config_info = configs[0].clone();
    let prefix = match config_info.normalized_name.rsplit_once('/') {
        Some((parent, _)) if !parent.is_empty() => format!("{}/", parent),
        _ => String::new(),
    };
    if entries
        .iter()
        .any(|e| !e.is_dir && !e.normalized_name.starts_with(&prefix))
    {
        return Err("插件目录之外存在额外文件".to_string());
    }
    if config_info.size > 2 * 1024 * 1024 {
        return Err("config.json 过大".to_string());
    }

    let mut cfg_file = archive
        .by_index(config_info.archive_index)
        .map_err(|e| e.to_string())?;
    let mut cfg_bytes = Vec::new();
    cfg_file.read_to_end(&mut cfg_bytes).map_err(|e| e.to_string())?;
    let cfg_str = std::str::from_utf8(cfg_bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&cfg_bytes))
        .map_err(|e| e.to_string())?;
    let config: Value = serde_json::from_str(cfg_str).map_err(|e| e.to_string())?;
    let pid = config.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if !config.is_object() || !valid_plugin_id(pid) {
        return Err("插件 ID 不合法".to_string());
    }

    Ok((config, prefix, entries))
}

pub fn extract_plugin(
    zip_path: &Path,
    target: &Path,
    max_expanded: u64,
    max_files: usize,
) -> Result<Value, String> {
    let file = File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|e| e.to_string())?;
    let (config, prefix, entries) = inspect_archive(&mut archive, max_expanded, max_files)?;

    let mut volume = resolve_real_path(target);
    while !volume.exists() {
        let Some(p) = volume.parent() else { break };
        volume = p.to_path_buf();
    }
    let required: u64 = entries.iter().map(|e| e.size).sum::<u64>()
        + (entries.len() as u64) * 4096
        + 512 * 1024 * 1024;
    let free = available_disk_space(&volume);
    if free < required {
        return Err(format!(
            "插件安装磁盘空间不足，至少需要 {:.2} GiB 可用空间",
            (required as f64) / ((1024u64 * 1024 * 1024) as f64)
        ));
    }

    for info in &entries {
        let relative = info
            .normalized_name
            .strip_prefix(&prefix)
            .unwrap_or("")
            .trim_end_matches('/');
        if relative.is_empty() {
            continue;
        }
        let mut dest = target.to_path_buf();
        for seg in relative.split('/') {
            if !seg.is_empty() {
                dest.push(seg);
            }
        }
        if info.is_dir {
            fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
        } else {
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut zf = archive
                .by_index(info.archive_index)
                .map_err(|e| e.to_string())?;
            let mut out = File::create(&dest).map_err(|e| e.to_string())?;
            io::copy(&mut zf, &mut out).map_err(|e| e.to_string())?;
        }
    }

    Ok(config)
}

pub fn replace_plugin(zip_path: &Path, destination: &Path) -> Result<Value, String> {
    let parent = destination
        .parent()
        .ok_or_else(|| "Invalid plugin destination".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temp_dir = parent.join(format!(".plugin-install-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;
    let mut preserve_backup = false;

    let res = (|| -> Result<Value, String> {
        let stage = temp_dir.join("new");
        let backup = temp_dir.join("previous");
        fs::create_dir_all(&stage).map_err(|e| e.to_string())?;
        let config = extract_plugin(zip_path, &stage, MAX_INSTALL_EXPANDED, MAX_INSTALL_FILES)?;

        if destination.is_symlink() {
            return Err("安装目录不能是符号链接".to_string());
        }
        if destination.exists() {
            let old_path = destination.join("config.json");
            let old = if old_path.exists() {
                load_json_file(&old_path).unwrap_or(Value::Object(Default::default()))
            } else {
                Value::Object(Default::default())
            };
            if old.get("id").and_then(|v| v.as_str()) != config.get("id").and_then(|v| v.as_str()) {
                return Err("安装目标与插件 ID 不一致".to_string());
            }
            let old_src = old.get("marketplace");
            let new_src = config.get("marketplace");
            if old_src != new_src {
                let s1 = old_src.and_then(|m| m.get("source"));
                let s2 = new_src.and_then(|m| m.get("source"));
                let o1 = old_src.and_then(|m| m.get("owner_github_id"));
                let o2 = new_src.and_then(|m| m.get("owner_github_id"));
                if s1 != s2 || o1 != o2 {
                    return Err("不能用不同来源或不同作者的插件覆盖已有安装".to_string());
                }
            }
            fs::rename(destination, &backup).map_err(|e| e.to_string())?;
        }

        if let Err(e) = fs::rename(&stage, destination) {
            if backup.exists() {
                if fs::rename(&backup, destination).is_err() {
                    preserve_backup = true;
                    return Err(format!("恢复旧插件失败，旧版本已保留在: {}", backup.display()));
                }
            }
            return Err(e.to_string());
        }
        Ok(config)
    })();

    if !preserve_backup {
        let _ = fs::remove_dir_all(&temp_dir);
    }
    res
}

pub fn pack_source(directory: &Path, output: &Path) -> Result<(Value, usize), String> {
    let source = resolve_real_path(directory);
    if !source.is_dir() || !source.join("config.json").is_file() {
        return Err("请选择包含 config.json 的插件目录".to_string());
    }
    let output_real = resolve_real_path(output);
    let mut files = Vec::new();
    collect_packable(&source, &source, &mut files)?;

    let out_file = File::create(output).map_err(|e| e.to_string())?;
    let mut writer = ZipWriter::new(out_file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    let mut count = 0usize;
    let mut total = 0u64;
    for abs in files {
        if resolve_real_path(&abs) == output_real {
            continue;
        }
        let name = abs
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let lower = name.to_ascii_lowercase();
        if matches!(name.as_str(), ".env" | "id_rsa" | "id_ed25519")
            || (lower.contains("private") && (lower.ends_with(".pem") || lower.ends_with(".key")))
        {
            return Err(format!("源码目录包含疑似凭据文件，请先移出: {}", name));
        }
        let size = abs.metadata().map(|m| m.len()).unwrap_or(0);
        count += 1;
        total += size;
        if count > MAX_FILES || total > MAX_EXPANDED {
            return Err("插件目录超过文件数量或大小限制".to_string());
        }
        let rel = abs
            .strip_prefix(&source)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        writer.start_file(&rel, options).map_err(|e| e.to_string())?;
        let mut f = File::open(&abs).map_err(|e| e.to_string())?;
        io::copy(&mut f, &mut writer).map_err(|e| e.to_string())?;
    }
    writer.finish().map_err(|e| e.to_string())?;

    let verify_f = File::open(output).map_err(|e| e.to_string())?;
    let mut verify_zip = ZipArchive::new(verify_f).map_err(|e| e.to_string())?;
    let (cfg, _, _) = inspect_archive(&mut verify_zip, MAX_EXPANDED, MAX_FILES)?;
    Ok((cfg, count))
}

fn collect_packable(root: &Path, cur: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    const IGNORED: &[&str] = &[".git", "__pycache__", ".cache", ".venv"];
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    for entry in fs::read_dir(cur).map_err(|e| e.to_string())?.flatten() {
        let p = entry.path();
        if entry
            .file_type()
            .map(|ft| ft.is_symlink())
            .unwrap_or(false)
        {
            return Err("插件源码不能包含符号链接".to_string());
        }
        if p.is_dir() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !IGNORED.contains(&name.as_str()) {
                dirs.push(p);
            }
        } else if p.is_file() {
            files.push(p);
        }
    }
    files.sort();
    dirs.sort();
    out.extend(files);
    for d in dirs {
        collect_packable(root, &d, out)?;
    }
    Ok(())
}

pub fn package_upload(zip_path: &Path, output: &Path, version: &str) -> Result<(Value, usize), String> {
    let ver_re = &*RE_UPLOAD_SEMVER;
    if version.len() > 128 || !ver_re.is_match(version) {
        return Err("版本号必填，格式例如 1.0.0 或 1.0.0-beta.1".to_string());
    }
    if resolve_real_path(zip_path) == resolve_real_path(output) {
        return Err("上传副本不能覆盖原安装包".to_string());
    }

    let src_file = File::open(zip_path).map_err(|e| e.to_string())?;
    let mut source = ZipArchive::new(src_file).map_err(|e| e.to_string())?;
    let (mut config, prefix, entries) = inspect_archive(&mut source, MAX_EXPANDED, MAX_FILES)?;
    if let Some(obj) = config.as_object_mut() {
        obj.insert("version".into(), Value::String(version.to_string()));
    }

    let dst_file = File::create(output).map_err(|e| e.to_string())?;
    let mut target = ZipWriter::new(dst_file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let cfg_target = format!("{}config.json", prefix);

    for info in &entries {
        if info.is_dir {
            continue;
        }
        let mut entry_opts = options;
        if info.unix_mode != 0 {
            entry_opts = entry_opts.unix_permissions(info.unix_mode);
        }
        target
            .start_file(&info.normalized_name, entry_opts)
            .map_err(|e| e.to_string())?;
        if info.normalized_name == cfg_target {
            let text = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
            target
                .write_all(text.as_bytes())
                .map_err(|e| e.to_string())?;
        } else {
            let mut src_entry = source
                .by_index(info.archive_index)
                .map_err(|e| e.to_string())?;
            io::copy(&mut src_entry, &mut target).map_err(|e| e.to_string())?;
        }
    }
    target.finish().map_err(|e| e.to_string())?;
    Ok((config, entries.len()))
}

pub async fn preview_plugin_archive(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(data): Json<Value>,
) -> Response {
    if !is_valid_desktop_token_header(&state, &headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "需要有效的桌面程序会话" })),
        )
            .into_response();
    }
    let Some(zip_path) = data.get("zipPath").and_then(|v| v.as_str()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "zipPath required" })),
        )
            .into_response();
    };
    let rel_file = data.get("file").and_then(|v| v.as_str()).unwrap_or("");
    let res = (|| -> Result<String, String> {
        let f = File::open(zip_path).map_err(|e| e.to_string())?;
        let mut archive = ZipArchive::new(f).map_err(|e| e.to_string())?;
        let (_, prefix, entries) = inspect_archive(&mut archive, MAX_EXPANDED, MAX_FILES)?;
        let wanted = format!("{}{}", prefix, rel_file);
        let found = entries
            .iter()
            .find(|e| e.normalized_name == wanted)
            .ok_or_else(|| format!("There is no item named '{}' in the archive", wanted))?;
        if found.size > 512 * 1024 {
            return Err("文件超过 512 KiB 文本预览限制".to_string());
        }
        let mut zf = archive
            .by_index(found.archive_index)
            .map_err(|e| e.to_string())?;
        let mut raw = Vec::new();
        zf.read_to_end(&mut raw).map_err(|e| e.to_string())?;
        if memchr::memchr(0, &raw).is_some() {
            return Err("二进制文件不能作为文本预览".to_string());
        }
        Ok(String::from_utf8_lossy(&raw).into_owned())
    })();
    match res {
        Ok(text) => Json(json!({ "text": text })).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

pub async fn prepare_plugin_source(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(data): Json<Value>,
) -> Response {
    if !is_valid_desktop_token_header(&state, &headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "需要有效的桌面程序会话" })),
        )
            .into_response();
    }
    let Some(zip_path) = data.get("zipPath").and_then(|v| v.as_str()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": "zipPath required" })),
        )
            .into_response();
    };
    let dir = std::env::temp_dir().join(format!("primigenius-source-{}", uuid::Uuid::new_v4().simple()));
    let res = (|| -> Result<Value, String> {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        extract_plugin(Path::new(zip_path), &dir, MAX_EXPANDED, MAX_FILES)?;
        let f = File::open(zip_path).map_err(|e| e.to_string())?;
        let mut archive = ZipArchive::new(f).map_err(|e| e.to_string())?;
        let (_, prefix, entries) = inspect_archive(&mut archive, MAX_EXPANDED, MAX_FILES)?;
        let mut modes = HashMap::new();
        for e in entries {
            if !e.is_dir {
                let rel = e.normalized_name.strip_prefix(&prefix).unwrap_or(&e.normalized_name);
                let mode = if (e.unix_mode & 0o111) != 0 {
                    "100755"
                } else {
                    "100644"
                };
                modes.insert(rel.to_string(), mode.to_string());
            }
        }
        let idx = source_index(&dir, Some(&modes))?;
        Ok(json!({
            "status": "success",
            "directory": dir.to_string_lossy().into_owned(),
            "index": idx,
        }))
    })();
    match res {
        Ok(payload) => Json(payload).into_response(),
        Err(e) => {
            let _ = fs::remove_dir_all(&dir);
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "status": "error", "message": e })),
            )
                .into_response()
        }
    }
}

pub async fn package_plugin_source(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: axum::http::Uri,
    Json(data): Json<Value>,
) -> Response {
    if !is_valid_desktop_token_header(&state, &headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "需要有效的桌面程序会话" })),
        )
            .into_response();
    }
    let dest = std::env::temp_dir().join(format!("primigenius-market-{}.zip", uuid::Uuid::new_v4().simple()));
    let is_upload = uri.path() == "/prepare-plugin-upload";
    let res = if is_upload {
        let zp = data.get("zipPath").and_then(|v| v.as_str()).unwrap_or("");
        let ver = data.get("version").and_then(|v| v.as_str()).unwrap_or("");
        package_upload(Path::new(zp), &dest, ver)
    } else {
        let dir = data.get("directory").and_then(|v| v.as_str()).unwrap_or("");
        pack_source(Path::new(dir), &dest)
    };
    match res {
        Ok((config, count)) => Json(json!({
            "status": "success",
            "zipPath": dest.to_string_lossy().into_owned(),
            "config": config,
            "file_count": count,
        }))
        .into_response(),
        Err(e) => {
            let _ = fs::remove_file(&dest);
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "status": "error", "message": e })),
            )
                .into_response()
        }
    }
}

pub async fn install_plugin_panel(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let Some(zip_path) = data.get("zipPath").and_then(|v| v.as_str()) else {
        return Json(json!({ "status": "error", "message": "zipPath required" })).into_response();
    };
    let res = (|| -> Result<(String, String), String> {
        let f = File::open(zip_path).map_err(|e| e.to_string())?;
        let mut archive = ZipArchive::new(f).map_err(|e| e.to_string())?;
        let (cfg, _, _) = inspect_archive(&mut archive, MAX_INSTALL_EXPANDED, MAX_INSTALL_FILES)?;
        drop(archive);

        if let Some(expected) = data.get("expected").filter(|v| !v.is_null()) {
            let origin = cfg.get("marketplace");
            if cfg.get("id") != expected.get("id")
                || cfg.get("version") != expected.get("version")
                || origin.and_then(|m| m.get("source")) != expected.get("source")
                || origin.and_then(|m| m.get("owner_github_id")) != expected.get("owner_github_id")
            {
                return Err("插件内容与已验证的安装清单不一致".to_string());
            }
        }

        let pid = cfg.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let dest = if let Some(existing_cfg) = state.plugin_registry.find_config_by_id(pid) {
            existing_cfg
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| state.paths.plugins_dir.join("linux").join(pid))
        } else {
            let ptype = cfg
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if ptype.starts_with('r') {
                state.paths.plugins_dir.join("r").join(pid)
            } else {
                state.paths.plugins_dir.join("linux").join(pid)
            }
        };

        let lock = state.path_locks.get(&dest);
        let _guard = lock.lock().unwrap();
        let installed = replace_plugin(Path::new(zip_path), &dest)?;
        state.plugin_registry.invalidate_plugin_cache();
        Ok((
            installed
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            installed
                .get("version")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
        ))
    })();

    match res {
        Ok((plugin_id, version)) => Json(json!({
            "status": "success",
            "pluginId": plugin_id,
            "version": version,
        }))
        .into_response(),
        Err(e) => Json(json!({ "status": "error", "message": e })).into_response(),
    }
}

pub async fn uninstall_plugin(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let Some(plugin_id) = data.get("pluginId").and_then(|v| v.as_str()) else {
        return Json(json!({ "status": "error", "message": "pluginId required" })).into_response();
    };
    if let Some(config_path) = state.plugin_registry.find_config_by_id(plugin_id) {
        if let Some(folder) = config_path.parent() {
            match fs::remove_dir_all(folder) {
                Ok(()) => {
                    state.plugin_registry.invalidate_plugin_cache();
                    return Json(json!({ "status": "success" })).into_response();
                }
                Err(e) => {
                    return Json(json!({ "status": "error", "message": e.to_string() }))
                        .into_response();
                }
            }
        }
    }
    Json(json!({ "status": "error", "message": "Plugin not found" })).into_response()
}
