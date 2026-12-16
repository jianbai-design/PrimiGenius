use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use hyper::Method;
use serde_json::{json, Value};

use crate::config::{resolve_real_path, AppPaths};
use crate::podman_manager::PodmanManager;
use crate::runtime_selection::{host_path, read_registrations, same_path};

pub const PRUNE_AGE_DAYS: i64 = 7;
pub const GIB: u64 = 1024 * 1024 * 1024;
pub const PROTECTED_R_LABEL: &str = "org.primigenius.r-version";

pub fn is_inactive_state(state: &str) -> bool {
    matches!(
        state.to_ascii_lowercase().as_str(),
        "configured" | "created" | "exited" | "stopped" | "dead"
    )
}

pub fn registered_disk(wsl_distro_name: &str, podman_data_dir: &Path) -> Result<PathBuf, String> {
    let entries = read_registrations();
    let target_name = wsl_distro_name.to_ascii_lowercase();
    let matches: Vec<_> = entries
        .iter()
        .filter(|e| {
            e.name
                .as_deref()
                .map(|n| n.to_ascii_lowercase() == target_name)
                .unwrap_or(false)
        })
        .collect();
    if matches.len() != 1 {
        return Err("A unique WSL registration could not be verified".to_string());
    }
    let entry = matches[0];
    let filename = &entry.disk_name;
    let base = entry.base.as_deref().unwrap_or("");
    let disk_ext_ok = Path::new(filename)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("vhdx"))
        .unwrap_or(false);

    if entry.version != 2
        || base.is_empty()
        || !Path::new(base).is_absolute()
        || filename.is_empty()
        || Path::new(filename)
            .file_name()
            .and_then(|s| s.to_str())
            != Some(filename.as_str())
        || !disk_ext_ok
        || filename.contains(':')
    {
        return Err("The WSL registration does not identify a valid VHDX".to_string());
    }

    let disk = fs::canonicalize(host_path(base).join(filename))
        .map_err(|e| format!("Could not resolve registered VHDX: {}", e))?;
    let root = fs::canonicalize(podman_data_dir)
        .map_err(|e| format!("Could not resolve runtime data directory: {}", e))?;
    if !crate::config::is_subpath(&disk, &root, true) || !disk.is_file() {
        return Err(
            "The registered VHDX must be a single file in the runtime data directory".to_string(),
        );
    }

    for other in &entries {
        if other.id == entry.id {
            continue;
        }
        if let Some(ref ob) = other.base {
            if !ob.is_empty() && !other.disk_name.is_empty() {
                let candidate = host_path(ob).join(&other.disk_name);
                if candidate.exists() {
                    if let Ok(resolved_cand) = fs::canonicalize(&candidate) {
                        if same_path(&resolved_cand, &disk) {
                            return Err("Another WSL distribution uses the same VHDX".to_string());
                        }
                    }
                }
            }
        }
    }
    Ok(disk)
}

#[cfg(windows)]
pub fn allocated_bytes(disk: &Path) -> Result<u64, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::Storage::FileSystem::GetCompressedFileSizeW;

    let wide: Vec<u16> = disk
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut high: u32 = 0;
    let low = unsafe { GetCompressedFileSizeW(wide.as_ptr(), &mut high) };
    if low == u32::MAX {
        let err = unsafe { GetLastError() };
        if err != 0 {
            return Err(format!("GetCompressedFileSizeW failed (winerror {})", err));
        }
    }
    Ok(((high as u64) << 32) | (low as u64))
}

#[cfg(not(windows))]
pub fn allocated_bytes(disk: &Path) -> Result<u64, String> {
    Ok(fs::metadata(disk).map_err(|e| e.to_string())?.len())
}

#[cfg(windows)]
pub fn is_sparse_file(disk: &Path) -> Option<bool> {
    use std::os::windows::fs::MetadataExt;
    let meta = fs::metadata(disk).ok()?;
    const FILE_ATTRIBUTE_SPARSE_FILE: u32 = 0x00000200;
    Some((meta.file_attributes() & FILE_ATTRIBUTE_SPARSE_FILE) != 0)
}

#[cfg(not(windows))]
pub fn is_sparse_file(_disk: &Path) -> Option<bool> {
    None
}

#[cfg(windows)]
pub fn available_free_space(dir: &Path) -> u64 {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let wide: Vec<u16> = dir
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut free = 0u64;
    let mut total = 0u64;
    let mut total_free = 0u64;
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, &mut total, &mut total_free) };
    if ok != 0 {
        free
    } else {
        0
    }
}

#[cfg(not(windows))]
pub fn available_free_space(_dir: &Path) -> u64 {
    0
}

#[cfg(windows)]
fn compact_disk_once(disk: &Path) -> Result<(), u32> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};

    #[repr(C)]
    struct VirtualStorageType {
        device_id: u32,
        vendor_id: [u8; 16],
    }

    type FnOpenVirtualDisk = unsafe extern "system" fn(
        *const VirtualStorageType,
        *const u16,
        u32,
        u32,
        *const c_void,
        *mut HANDLE,
    ) -> u32;
    type FnCompactVirtualDisk =
        unsafe extern "system" fn(HANDLE, u32, *const c_void, *const c_void) -> u32;

    let dll_name: Vec<u16> = "virtdisk.dll\0".encode_utf16().collect();
    let hmod = unsafe { LoadLibraryW(dll_name.as_ptr()) };
    if hmod.is_null() {
        return Err(126);
    }

    let p_open = unsafe { GetProcAddress(hmod, b"OpenVirtualDisk\0".as_ptr()) };
    let p_compact = unsafe { GetProcAddress(hmod, b"CompactVirtualDisk\0".as_ptr()) };
    let (Some(open_sym), Some(compact_sym)) = (p_open, p_compact) else {
        return Err(127);
    };
    let open_fn: FnOpenVirtualDisk = unsafe { std::mem::transmute(open_sym) };
    let compact_fn: FnCompactVirtualDisk = unsafe { std::mem::transmute(compact_sym) };

    // Microsoft Virtual Storage Type vendor GUID {ec984aec-a0f9-47e9-901f-71415a66345b}
    let disk_type = VirtualStorageType {
        device_id: 3, // VIRTUAL_STORAGE_TYPE_DEVICE_VHDX
        vendor_id: [
            0xec, 0x98, 0x4a, 0xec, 0xf9, 0xa0, 0xe9, 0x47, 0x90, 0x1f, 0x71, 0x41, 0x5a, 0x66,
            0x34, 0x5b,
        ],
    };

    let wide_path: Vec<u16> = disk
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut handle: HANDLE = std::ptr::null_mut();
    // VIRTUAL_DISK_ACCESS_METAOPS = 0x00200000
    let code = unsafe {
        open_fn(
            &disk_type,
            wide_path.as_ptr(),
            0x00200000,
            0,
            std::ptr::null(),
            &mut handle,
        )
    };
    if code != 0 {
        return Err(code);
    }
    let rc = unsafe { compact_fn(handle, 0, std::ptr::null(), std::ptr::null()) };
    unsafe {
        CloseHandle(handle);
    }
    if rc != 0 {
        return Err(rc);
    }
    Ok(())
}

#[cfg(windows)]
fn compact_disk_with_retries(disk: &Path, retries: usize, delay: Duration) -> Result<(), u32> {
    let attempts = retries.max(1);
    for attempt in 0..attempts {
        match compact_disk_once(disk) {
            Ok(()) => return Ok(()),
            Err(code) if matches!(code, 32 | 33) && attempt + 1 < attempts => {
                std::thread::sleep(delay);
            }
            Err(code) => return Err(code),
        }
    }
    Err(32)
}

#[cfg(windows)]
pub fn run_elevated_windows_command(
    executable: &Path,
    args: &[String],
    timeout: Duration,
) -> Option<u32> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn quote_win_arg(a: &str) -> String {
        if !a.is_empty() && !a.contains([' ', '\t', '"']) {
            a.to_string()
        } else {
            format!("\"{}\"", a.replace('"', "\\\""))
        }
    }

    let verb = to_wide("runas");
    let exe_w: Vec<u16> = executable
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let param_str = args
        .iter()
        .map(|a| quote_win_arg(a))
        .collect::<Vec<_>>()
        .join(" ");
    let params_w = to_wide(&param_str);

    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS;
    info.lpVerb = verb.as_ptr();
    info.lpFile = exe_w.as_ptr();
    info.lpParameters = params_w.as_ptr();
    info.nShow = 0; // SW_HIDE

    let launched = unsafe { ShellExecuteExW(&mut info) };
    if launched == 0 || info.hProcess.is_null() {
        return None;
    }
    let ms = timeout.as_millis().max(1).min(u32::MAX as u128) as u32;
    let wait_res = unsafe { WaitForSingleObject(info.hProcess, ms) };
    let mut exit_code = 1u32;
    let out = if wait_res == WAIT_OBJECT_0 {
        let ok = unsafe { GetExitCodeProcess(info.hProcess, &mut exit_code) };
        if ok != 0 {
            Some(exit_code)
        } else {
            None
        }
    } else {
        None
    };
    unsafe {
        CloseHandle(info.hProcess);
    }
    out
}

#[cfg(not(windows))]
pub fn run_elevated_windows_command(
    _executable: &Path,
    _args: &[String],
    _timeout: Duration,
) -> Option<u32> {
    None
}

#[cfg(windows)]
fn compact_disk_elevated(channel: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut args = vec!["--compact-vhdx".to_string()];
    if matches!(channel, "stable" | "dev") {
        args.push("--channel".to_string());
        args.push(channel.to_string());
    }
    let code = run_elevated_windows_command(&exe, &args, Duration::from_secs(1800))
        .ok_or_else(|| {
            "VHDX compaction requires administrator permission (UAC was cancelled or timed out)"
                .to_string()
        })?;
    if code != 0 {
        return Err(format!("Elevated VHDX compaction failed (exit code {})", code));
    }
    Ok(())
}

#[cfg(windows)]
pub fn compact_registered_disk_cli(install_dir: &Path, channel: &str) -> i32 {
    if matches!(channel, "stable" | "dev") {
        std::env::set_var("PRIMIGENIUS_CHANNEL", channel);
    }
    let paths = AppPaths::for_root(install_dir.to_path_buf(), None);
    let log_fn = std::sync::Arc::new(|_: &str| {});
    let mgr = PodmanManager::new(
        paths.app_install_dir.clone(),
        Some(if matches!(channel, "stable" | "dev") {
            channel.to_string()
        } else {
            paths.runtime_channel
        }),
        log_fn,
    );
    let Ok(disk) = registered_disk(&mgr.wsl_distro_name(), &mgr.podman_data_dir()) else {
        return 1;
    };
    if compact_disk_with_retries(&disk, 20, Duration::from_millis(500)).is_err() {
        return 1;
    }
    0
}

#[cfg(not(windows))]
pub fn compact_registered_disk_cli(_install_dir: &Path, _channel: &str) -> i32 {
    1
}

fn int_val(obj: &Value, key: &str) -> u64 {
    obj.get(key)
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_i64().map(|i| i.max(0) as u64))
        })
        .unwrap_or(0)
}

fn older_than(item: &Value, cutoff: DateTime<Utc>) -> bool {
    let Some(created) = item.get("Created").and_then(Value::as_str) else {
        return false;
    };
    DateTime::parse_from_rfc3339(created)
        .map(|dt| dt.with_timezone(&Utc) < cutoff)
        .unwrap_or(false)
}

pub fn summarize_usage(
    report: &Value,
    cutoff: DateTime<Utc>,
    protected_image_ids: &HashSet<String>,
) -> Value {
    let images = report
        .get("Images")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let containers = report
        .get("Containers")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let volumes = report
        .get("Volumes")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut protected = HashSet::new();
    for raw in protected_image_ids {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            protected.insert(trimmed.to_string());
            protected.insert(trimmed.strip_prefix("sha256:").unwrap_or(trimmed).to_string());
        }
    }
    let is_protected = |img_id: &str| -> bool {
        let r = img_id.trim();
        !r.is_empty()
            && (protected.contains(r)
                || protected.contains(r.strip_prefix("sha256:").unwrap_or(r)))
    };

    let mut tagged: HashSet<String> = HashSet::new();
    for img in images {
        let tag = img.get("Tag").and_then(Value::as_str).unwrap_or("");
        if !tag.is_empty() && tag != "<none>" {
            if let Some(id) = img.get("ImageID").and_then(Value::as_str) {
                tagged.insert(id.to_string());
            }
        }
    }

    let mut all_dangling: HashMap<String, &Value> = HashMap::new();
    for img in images {
        let Some(img_id) = img.get("ImageID").and_then(Value::as_str) else {
            continue;
        };
        if !img_id.is_empty()
            && !tagged.contains(img_id)
            && int_val(img, "Containers") == 0
            && !is_protected(img_id)
        {
            all_dangling.insert(img_id.to_string(), img);
        }
    }

    let candidates: Vec<&Value> = all_dangling
        .values()
        .copied()
        .filter(|img| older_than(img, cutoff))
        .collect();
    let all_stopped: Vec<&Value> = containers
        .iter()
        .filter(|c| is_inactive_state(c.get("Status").and_then(Value::as_str).unwrap_or("")))
        .collect();
    let stopped: Vec<&Value> = all_stopped
        .iter()
        .copied()
        .filter(|c| older_than(c, cutoff))
        .collect();

    let candidate_bytes: u64 = candidates.iter().map(|i| int_val(i, "UniqueSize")).sum::<u64>()
        + stopped.iter().map(|c| int_val(c, "RWSize")).sum::<u64>();
    let all_candidate_bytes: u64 = all_dangling.values().map(|i| int_val(i, "UniqueSize")).sum::<u64>()
        + all_stopped.iter().map(|c| int_val(c, "RWSize")).sum::<u64>();

    let active_containers = containers
        .iter()
        .filter(|c| !is_inactive_state(c.get("Status").and_then(Value::as_str).unwrap_or("")))
        .count();

    json!({
        "image_bytes": int_val(report, "ImagesSize"),
        "container_bytes": containers.iter().map(|c| int_val(c, "RWSize")).sum::<u64>(),
        "volume_bytes": volumes.iter().map(|v| int_val(v, "Size")).sum::<u64>(),
        "dangling_images": candidates.len(),
        "stopped_containers": stopped.len(),
        "candidate_bytes": candidate_bytes,
        "all_dangling_images": all_dangling.len(),
        "all_stopped_containers": all_stopped.len(),
        "all_candidate_bytes": all_candidate_bytes,
        "active_containers": active_containers,
    })
}

pub fn cutoff_utc() -> DateTime<Utc> {
    Utc::now() - chrono::Duration::days(PRUNE_AGE_DAYS)
}

pub async fn diagnose(mgr: &Arc<PodmanManager>, api_version: &str, ready: bool) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("ready".into(), Value::Bool(ready));
    map.insert("prune_age_days".into(), Value::from(PRUNE_AGE_DAYS));

    let distro = mgr.wsl_distro_name();
    let data_dir = mgr.podman_data_dir();
    if cfg!(windows) {
        match registered_disk(&distro, &data_dir) {
            Ok(disk) => {
                if let Ok(alloc) = allocated_bytes(&disk) {
                    map.insert("vhdx_bytes".into(), Value::from(alloc));
                }
                if let Some(parent) = disk.parent() {
                    map.insert(
                        "host_free_bytes".into(),
                        Value::from(available_free_space(parent)),
                    );
                }
                if let Some(sp) = is_sparse_file(&disk) {
                    map.insert("sparse_enabled".into(), Value::Bool(sp));
                } else {
                    map.insert("sparse_enabled".into(), Value::Null);
                }
            }
            Err(err) => {
                map.insert("disk_error".into(), Value::String(err));
            }
        }
        let reclaim_st = read_wsl_memory_reclaim_status(wslconfig_path().as_deref());
        if let Some(obj) = reclaim_st.as_object() {
            if let Some(v) = obj.get("mode") {
                map.insert("memory_reclaim_mode".into(), v.clone());
            }
            if let Some(v) = obj.get("enabled") {
                map.insert("memory_reclaim_enabled".into(), v.clone());
            }
            if let Some(v) = obj.get("path") {
                map.insert("wslconfig_path".into(), v.clone());
            }
        }
    }

    if ready {
        let client = mgr.engine_client();
        match client
            .libpod_json(api_version, Method::GET, "system/df", &[], Duration::from_secs(30))
            .await
        {
            Ok(report) => {
                let filters_json = json!({ "label": [PROTECTED_R_LABEL] }).to_string();
                let mut protected = HashSet::new();
                if let Ok(Value::Array(rows)) = client
                    .libpod_json(
                        api_version,
                        Method::GET,
                        "images/json",
                        &[("filters", &filters_json)],
                        Duration::from_secs(10),
                    )
                    .await
                {
                    for row in rows {
                        let raw = row
                            .get("Id")
                            .or_else(|| row.get("ID"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim();
                        if !raw.is_empty() {
                            protected.insert(raw.to_string());
                            protected.insert(
                                raw.strip_prefix("sha256:").unwrap_or(raw).to_string(),
                            );
                        }
                    }
                }
                let summary = summarize_usage(&report, cutoff_utc(), &protected);
                if let Some(obj) = summary.as_object() {
                    for (k, v) in obj {
                        map.insert(k.clone(), v.clone());
                    }
                }
            }
            Err(err) => {
                map.insert("usage_error".into(), Value::String(err));
            }
        }

        if cfg!(windows) {
            let statfs_res = mgr
                .engine_client()
                .fs_statfs("/", false, Duration::from_secs(10))
                .await;
            let mut populated = false;
            if let Ok(Some(v)) = statfs_res {
                if let (Some(used_b), Some(free_b)) = (
                    v.get("used_bytes").and_then(Value::as_u64),
                    v.get("avail_bytes").and_then(Value::as_u64),
                ) {
                    map.insert("wsl_used_bytes".into(), Value::from(used_b));
                    map.insert("wsl_free_bytes".into(), Value::from(free_b));
                    if let Some(vhdx_b) = map.get("vhdx_bytes").and_then(Value::as_u64) {
                        map.insert(
                            "compact_hint_bytes".into(),
                            Value::from(vhdx_b.saturating_sub(used_b)),
                        );
                    }
                    populated = true;
                }
            }
            if !populated {
                let mgr_c = Arc::clone(mgr);
                let res = tokio::task::spawn_blocking(move || {
                    mgr_c.run_wsl("LC_ALL=C df -Pk /", Duration::from_secs(10))
                })
                .await
                .ok()
                .flatten();
                if let Some(out) = res.filter(|r| r.code == 0) {
                    if let Some(last) = out.stdout.lines().last() {
                        let cols: Vec<&str> = last.split_whitespace().collect();
                        if cols.len() >= 4 {
                            if let (Ok(used), Ok(free)) =
                                (cols[2].parse::<u64>(), cols[3].parse::<u64>())
                            {
                                let used_b = used * 1024;
                                let free_b = free * 1024;
                                map.insert("wsl_used_bytes".into(), Value::from(used_b));
                                map.insert("wsl_free_bytes".into(), Value::from(free_b));
                                if let Some(vhdx_b) = map.get("vhdx_bytes").and_then(Value::as_u64) {
                                    map.insert(
                                        "compact_hint_bytes".into(),
                                        Value::from(vhdx_b.saturating_sub(used_b)),
                                    );
                                }
                            }
                        }
                    }
                } else {
                    map.insert(
                        "filesystem_error".into(),
                        Value::String("Could not read WSL filesystem usage".to_string()),
                    );
                }
            }
        }
    }

    Value::Object(map)
}

pub async fn ensure_idle(mgr: &Arc<PodmanManager>) -> Result<(), (bool, String)> {
    if !mgr.is_engine_ready().await {
        return Err((
            true,
            "Start the runtime before running storage maintenance".to_string(),
        ));
    }
    let client = mgr.engine_client();
    let list = client
        .list_containers(true, None, Duration::from_secs(10))
        .await
        .map_err(|e| (true, e))?;
    if list.iter().any(|c| {
        let st = c.get("State").and_then(Value::as_str).unwrap_or("");
        !is_inactive_state(st)
    }) {
        return Err((
            true,
            "Container activity detected. Wait for containers to finish".to_string(),
        ));
    }
    Ok(())
}

pub async fn prune(
    mgr: &Arc<PodmanManager>,
    api_version: &str,
    include_recent: bool,
) -> Result<Value, String> {
    let mut filters = serde_json::Map::new();
    filters.insert("label!".into(), json!([PROTECTED_R_LABEL]));
    if !include_recent {
        let ts = cutoff_utc().timestamp().to_string();
        filters.insert("until".into(), json!([ts]));
    }
    let filter_str = Value::Object(filters).to_string();
    let client = mgr.engine_client();
    let report = client
        .libpod_json(
            api_version,
            Method::POST,
            "system/prune",
            &[("filters", &filter_str)],
            Duration::from_secs(1800),
        )
        .await?;

    let mut out = serde_json::Map::new();
    out.insert(
        "reclaimed_bytes".into(),
        Value::from(int_val(&report, "ReclaimedSpace")),
    );
    let mut errors = Vec::new();
    for (key, field) in [
        ("containers", "ContainerPruneReports"),
        ("images", "ImagePruneReports"),
        ("pods", "PodPruneReport"),
        ("networks", "NetworkPruneReports"),
    ] {
        let rows = report
            .get(field)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let mut ok_count = 0usize;
        for row in rows {
            let err = row
                .get("Err")
                .or_else(|| row.get("Error"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if err.is_empty() {
                ok_count += 1;
            } else {
                errors.push(err.to_string());
            }
        }
        out.insert(key.into(), Value::from(ok_count));
    }
    if !errors.is_empty() {
        out.insert("warning".into(), Value::String(errors.join("; ")));
    }
    Ok(Value::Object(out))
}

fn running_other_wsl_distros(mgr: &PodmanManager) -> Option<Vec<String>> {
    let out = mgr.run_host_command(&["wsl", "--list", "--verbose"], Duration::from_secs(10))?;
    if out.code != 0 {
        return None;
    }
    let own = mgr.wsl_distro_name().to_ascii_lowercase();
    let mut others = Vec::new();
    for line in out.stdout.lines() {
        let cleaned = line.replace('\0', "").trim().trim_start_matches('*').trim().to_string();
        if cleaned.is_empty() {
            continue;
        }
        let parts: Vec<&str> = cleaned.split_whitespace().collect();
        if parts.len() >= 3
            && (parts[parts.len() - 1] == "1" || parts[parts.len() - 1] == "2")
            && parts[parts.len() - 2].eq_ignore_ascii_case("running")
        {
            let name = parts[..parts.len() - 2].join(" ");
            if !name.is_empty() && name.to_ascii_lowercase() != own {
                others.push(name);
            }
        }
    }
    Some(others)
}

#[cfg(windows)]
pub async fn compact_vhdx(mgr: &Arc<PodmanManager>) -> Value {
    let mut result = serde_json::Map::new();
    let distro = mgr.wsl_distro_name();
    let data_dir = mgr.podman_data_dir();
    let channel = mgr.runtime_channel.clone();

    let disk = match registered_disk(&distro, &data_dir) {
        Ok(d) => d,
        Err(e) => {
            result.insert("error".into(), Value::String(e));
            return Value::Object(result);
        }
    };
    let before = match allocated_bytes(&disk) {
        Ok(b) => b,
        Err(e) => {
            result.insert("error".into(), Value::String(e));
            return Value::Object(result);
        }
    };

    let fstrim_ok = match mgr
        .engine_client()
        .fs_fstrim("/", Duration::from_secs(300))
        .await
    {
        Ok(Some(v)) => v.get("ok").and_then(Value::as_bool) == Some(true),
        Ok(None) | Err(_) => {
            let mgr_c = Arc::clone(mgr);
            let fstrim = tokio::task::spawn_blocking(move || {
                mgr_c.run_wsl("sync && fstrim -v /", Duration::from_secs(300))
            })
            .await
            .ok()
            .flatten();
            fstrim.as_ref().map(|r| r.code == 0).unwrap_or(false)
        }
    };
    if !fstrim_ok {
        result.insert("error".into(), Value::String("WSL discard failed".to_string()));
        return Value::Object(result);
    }

    if let Err((_, msg)) = ensure_idle(mgr).await {
        result.insert("error".into(), Value::String(msg));
        return Value::Object(result);
    }

    let (_, _) = mgr.machine_stop("").await;
    let mgr_t = Arc::clone(mgr);
    let term_ok = tokio::task::spawn_blocking(move || {
        let term = mgr_t.run_host_command(&["wsl", "--terminate", &mgr_t.wsl_distro_name()], Duration::from_secs(60));
        term.map(|r| r.code == 0).unwrap_or(false)
    })
    .await
    .unwrap_or(false);

    if !term_ok {
        result.insert(
            "error".into(),
            Value::String("Could not terminate the runtime WSL distribution".to_string()),
        );
    } else if registered_disk(&distro, &data_dir).ok().as_ref() != Some(&disk) {
        result.insert(
            "error".into(),
            Value::String("The runtime disk changed during maintenance".to_string()),
        );
    } else {
        let mgr_h = Arc::clone(mgr);
        let disk_c = disk.clone();
        let ch = channel.clone();
        let compact_res = tokio::task::spawn_blocking(move || -> Result<(), (Option<u32>, String)> {
            let run_once = |retries: usize, delay: Duration| -> Result<(), u32> {
                match compact_disk_with_retries(&disk_c, retries, delay) {
                    Ok(()) => Ok(()),
                    Err(code) if matches!(code, 5 | 1314) => {
                        if let Err(_e) = compact_disk_elevated(&ch) {
                            return Err(5);
                        }
                        Ok(())
                    }
                    Err(code) => Err(code),
                }
            };
            match run_once(4, Duration::from_millis(250)) {
                Ok(()) => Ok(()),
                Err(code) if matches!(code, 32 | 33) => {
                    let others = running_other_wsl_distros(&mgr_h);
                    if others.as_deref() != Some(&[]) {
                        return Err((Some(code), format!("WSL disk in use ({:?})", others)));
                    }
                    let shut = mgr_h.run_host_command(&["wsl", "--shutdown"], Duration::from_secs(60));
                    if shut.map(|r| r.code != 0).unwrap_or(true) {
                        return Err((None, "Could not shut down WSL to release the virtual disk".to_string()));
                    }
                    match run_once(20, Duration::from_millis(500)) {
                        Ok(()) => Ok(()),
                        Err(code2) => Err((Some(code2), "The WSL virtual disk is still in use. Close other WSL sessions and try again.".to_string())),
                    }
                }
                Err(code) => Err((Some(code), format!("VHDX compaction failed (winerror {})", code))),
            }
        })
        .await
        .unwrap_or_else(|e| Err((None, e.to_string())));

        match compact_res {
            Ok(()) => {
                let after = allocated_bytes(&disk).unwrap_or(before);
                result.insert("vhdx_bytes".into(), Value::from(after));
                result.insert("reclaimed_bytes".into(), Value::from(before.saturating_sub(after)));
            }
            Err((Some(32 | 33), msg)) => {
                result.insert("code".into(), Value::String("wsl_disk_in_use".to_string()));
                result.insert("error".into(), Value::String(msg));
            }
            Err((_, msg)) => {
                result.insert("error".into(), Value::String(msg));
            }
        }
    }

    if !mgr.start_wsl_podman_service(true).await {
        let err = mgr.runtime_last_error();
        let msg = if err.is_empty() {
            "Runtime restart failed".to_string()
        } else {
            err
        };
        result.insert("warning".into(), Value::String(format!("Runtime restart failed: {}", msg)));
    }
    Value::Object(result)
}

#[cfg(not(windows))]
pub async fn compact_vhdx(_mgr: &Arc<PodmanManager>) -> Value {
    json!({ "error": "WSL disk maintenance is available on Windows only" })
}

#[cfg(windows)]
pub async fn enable_sparse(mgr: &Arc<PodmanManager>) -> Value {
    let mut result = serde_json::Map::new();
    let distro = mgr.wsl_distro_name();
    let data_dir = mgr.podman_data_dir();
    let disk = match registered_disk(&distro, &data_dir) {
        Ok(d) => d,
        Err(e) => {
            result.insert("error".into(), Value::String(e));
            return Value::Object(result);
        }
    };
    let before = match allocated_bytes(&disk) {
        Ok(b) => b,
        Err(e) => {
            result.insert("error".into(), Value::String(e));
            return Value::Object(result);
        }
    };
    if is_sparse_file(&disk) == Some(true) {
        return json!({
            "sparse_enabled": true,
            "already_enabled": true,
            "vhdx_bytes": before,
            "reclaimed_bytes": 0,
        });
    }
    if let Err((_, msg)) = ensure_idle(mgr).await {
        result.insert("error".into(), Value::String(msg));
        return Value::Object(result);
    }

    let (_, _) = mgr.machine_stop("").await;
    let mgr_s = Arc::clone(mgr);
    let disk_c = disk.clone();
    let res = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let term = mgr_s.run_host_command(&["wsl", "--terminate", &mgr_s.wsl_distro_name()], Duration::from_secs(60));
        if term.map(|r| r.code != 0).unwrap_or(true) {
            return Err("Could not terminate the runtime WSL distribution".to_string());
        }
        let dname = mgr_s.wsl_distro_name();
        let mut r = mgr_s.run_host_command(
            &["wsl", "--manage", &dname, "--set-sparse", "true"],
            Duration::from_secs(120),
        );
        let detail = r
            .as_ref()
            .map(|o| format!("{}{}", o.stderr, o.stdout))
            .unwrap_or_default();
        if r.as_ref().map(|o| o.code != 0).unwrap_or(true) && detail.contains("--allow-unsafe") {
            r = mgr_s.run_host_command(
                &["wsl", "--manage", &dname, "--set-sparse", "true", "--allow-unsafe"],
                Duration::from_secs(120),
            );
        }
        if r.as_ref().map(|o| o.code != 0).unwrap_or(true) {
            if running_other_wsl_distros(&mgr_s).as_deref() == Some(&[]) {
                let shut = mgr_s.run_host_command(&["wsl", "--shutdown"], Duration::from_secs(60));
                if shut.map(|o| o.code != 0).unwrap_or(true) {
                    return Err("Could not shut down WSL to release the virtual disk".to_string());
                }
                r = mgr_s.run_host_command(
                    &["wsl", "--manage", &dname, "--set-sparse", "true"],
                    Duration::from_secs(120),
                );
            }
        }
        if let Some(o) = r {
            if o.code == 0 {
                return Ok(());
            }
            let msg = if !o.stderr.trim().is_empty() {
                o.stderr.trim().to_string()
            } else {
                o.stdout.trim().to_string()
            };
            return Err(format!("Could not enable WSL sparse VHDX mode: {}", msg));
        }
        let _ = disk_c;
        Err("Could not enable WSL sparse VHDX mode".to_string())
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));

    match res {
        Ok(()) => {
            let after = allocated_bytes(&disk).unwrap_or(before);
            result.insert("sparse_enabled".into(), Value::Bool(is_sparse_file(&disk) == Some(true)));
            result.insert("already_enabled".into(), Value::Bool(false));
            result.insert("vhdx_bytes".into(), Value::from(after));
            result.insert("reclaimed_bytes".into(), Value::from(before.saturating_sub(after)));
        }
        Err(msg) => {
            result.insert("error".into(), Value::String(msg));
        }
    }

    if !mgr.start_wsl_podman_service(true).await {
        let err = mgr.runtime_last_error();
        let msg = if err.is_empty() {
            "Runtime restart failed".to_string()
        } else {
            err
        };
        result.insert("warning".into(), Value::String(format!("Runtime restart failed: {}", msg)));
    }
    Value::Object(result)
}

#[cfg(not(windows))]
pub async fn enable_sparse(_mgr: &Arc<PodmanManager>) -> Value {
    json!({ "error": "WSL disk maintenance is available on Windows only" })
}

pub fn wslconfig_path() -> Option<PathBuf> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    Some(PathBuf::from(home).join(".wslconfig"))
}

pub fn parse_wsl_auto_memory_reclaim(content: &str) -> Option<String> {
    let cleaned = content.strip_prefix('\u{FEFF}').unwrap_or(content);
    let mut section = String::new();
    let mut exp_val: Option<String> = None;
    let mut wsl2_val: Option<String> = None;

    for raw_line in cleaned.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        let no_comment = trimmed.split(['#', ';']).next().unwrap_or("").trim();
        if no_comment.starts_with('[') && no_comment.ends_with(']') {
            section = no_comment[1..no_comment.len() - 1]
                .trim()
                .to_ascii_lowercase();
            continue;
        }
        if !matches!(section.as_str(), "experimental" | "wsl2") {
            continue;
        }
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        if k.trim().eq_ignore_ascii_case("autoMemoryReclaim") {
            let val = v
                .split(['#', ';'])
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if !val.is_empty() {
                if section == "experimental" {
                    exp_val = Some(val);
                } else {
                    wsl2_val = Some(val);
                }
            }
        }
    }

    exp_val.or(wsl2_val)
}

pub fn merge_wslconfig_auto_memory_reclaim(existing: &str, mode: &str) -> (String, bool) {
    let cleaned = existing.strip_prefix('\u{FEFF}').unwrap_or(existing);
    let eol = if cleaned.contains("\r\n") || (cleaned.is_empty() && cfg!(windows)) {
        "\r\n"
    } else {
        "\n"
    };

    if cleaned.trim().is_empty() && cleaned.is_empty() {
        return (
            format!("[experimental]{eol}autoMemoryReclaim={mode}{eol}"),
            true,
        );
    }

    let had_trailing_nl = cleaned.ends_with('\n');
    let mut lines: Vec<String> = cleaned
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l).to_string())
        .collect();
    if had_trailing_nl {
        lines.pop();
    }

    let mut section = String::new();
    let mut exp_start: Option<usize> = None;
    let mut exp_end: Option<usize> = None;
    let mut exp_key: Option<(usize, String)> = None;
    let mut wsl2_key: Option<(usize, String)> = None;

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        let no_comment = trimmed.split(['#', ';']).next().unwrap_or("").trim();
        if no_comment.starts_with('[') && no_comment.ends_with(']') {
            if section == "experimental" && exp_end.is_none() {
                exp_end = Some(idx);
            }
            section = no_comment[1..no_comment.len() - 1]
                .trim()
                .to_ascii_lowercase();
            if section == "experimental" && exp_start.is_none() {
                exp_start = Some(idx);
                exp_end = None;
            }
            continue;
        }
        if matches!(section.as_str(), "experimental" | "wsl2") {
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim().eq_ignore_ascii_case("autoMemoryReclaim") {
                    let val = v
                        .split(['#', ';'])
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    if section == "experimental" {
                        exp_key = Some((idx, val));
                    } else {
                        wsl2_key = Some((idx, val));
                    }
                }
            }
        }
    }
    if section == "experimental" && exp_end.is_none() {
        exp_end = Some(lines.len());
    }

    if let Some((idx, cur_val)) = exp_key.or(wsl2_key) {
        if cur_val.eq_ignore_ascii_case(mode) {
            return (cleaned.to_string(), false);
        }
        let indent_len = lines[idx].len() - lines[idx].trim_start().len();
        let indent = &lines[idx][..indent_len];
        lines[idx] = format!("{indent}autoMemoryReclaim={mode}");
        let mut out = lines.join(eol);
        if had_trailing_nl {
            out.push_str(eol);
        }
        return (out, true);
    }

    if let (Some(sec_start), Some(sec_end)) = (exp_start, exp_end) {
        let mut insert_at = sec_end;
        while insert_at > sec_start + 1 && lines[insert_at - 1].trim().is_empty() {
            insert_at -= 1;
        }
        lines.insert(insert_at, format!("autoMemoryReclaim={mode}"));
        let mut out = lines.join(eol);
        if had_trailing_nl || insert_at == lines.len() - 1 {
            out.push_str(eol);
        }
        return (out, true);
    }

    if !lines.is_empty() && !lines.last().unwrap().trim().is_empty() {
        lines.push(String::new());
    }
    lines.push("[experimental]".to_string());
    lines.push(format!("autoMemoryReclaim={mode}"));
    let mut out = lines.join(eol);
    out.push_str(eol);
    (out, true)
}

pub fn read_wsl_memory_reclaim_status(path: Option<&Path>) -> Value {
    let path_str = path.map(|p| p.to_string_lossy().into_owned());
    let mode = path
        .filter(|p| p.is_file())
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|txt| parse_wsl_auto_memory_reclaim(&txt));
    let enabled = matches!(mode.as_deref(), Some("gradual" | "dropcache"));
    json!({
        "mode": mode,
        "enabled": enabled,
        "path": path_str,
    })
}

pub fn enable_wsl_memory_reclaim_at(path: &Path) -> Value {
    let path_str = path.to_string_lossy().into_owned();
    let existing = match fs::read_to_string(path) {
        Ok(txt) => txt,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => {
            return json!({
                "error": format!("Failed to read {}: {}", path_str, e),
            });
        }
    };

    if let Some(existing_mode) = parse_wsl_auto_memory_reclaim(&existing) {
        if matches!(existing_mode.as_str(), "gradual" | "dropcache") {
            return json!({
                "memory_reclaim_enabled": true,
                "memory_reclaim_mode": existing_mode,
                "already_enabled": true,
                "restart_required": false,
                "wslconfig_path": path_str,
            });
        }
    }

    let (updated, _) = merge_wslconfig_auto_memory_reclaim(&existing, "gradual");
    if let Some(parent) = path.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            return json!({
                "error": format!("Failed to create directory for {}: {}", path_str, e),
            });
        }
    }

    let tmp = path.with_file_name(format!(".wslconfig.primigenius.{}.tmp", uuid::Uuid::new_v4()));
    if let Err(e) = fs::write(&tmp, &updated) {
        return json!({
            "error": format!("Failed to write temporary .wslconfig: {}", e),
        });
    }
    if fs::rename(&tmp, path).is_err() {
        let write_res = fs::write(path, &updated);
        let _ = fs::remove_file(&tmp);
        if let Err(e) = write_res {
            return json!({
                "error": format!("Failed to update {}: {}", path_str, e),
            });
        }
    }

    json!({
        "memory_reclaim_enabled": true,
        "memory_reclaim_mode": "gradual",
        "already_enabled": false,
        "restart_required": true,
        "wslconfig_path": path_str,
    })
}

pub fn enable_wsl_memory_reclaim() -> Value {
    if !cfg!(windows) {
        return json!({ "error": "WSL configuration is available on Windows only" });
    }
    let Some(path) = wslconfig_path() else {
        return json!({ "error": "Could not resolve user profile directory for .wslconfig" });
    };
    enable_wsl_memory_reclaim_at(&path)
}

#[allow(dead_code)]
fn _resolve_check(p: &Path) -> PathBuf {
    resolve_real_path(p)
}
