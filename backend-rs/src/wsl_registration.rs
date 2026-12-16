use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::config::is_subpath;
use crate::runtime_selection::{
    read_registrations_with_default, WslRegData, WslRegValue, LXSS_SUBKEY,
};

pub struct RepairOutcome {
    pub action: String,
    pub archive: String,
    pub was_default: bool,
}

fn collect_vhdx_recursive(dir: &Path, out: &mut HashSet<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for ent in rd.flatten() {
        let p = ent.path();
        if p.is_dir() {
            collect_vhdx_recursive(&p, out);
        } else if p.is_file() {
            if p.extension()
                .and_then(|s| s.to_str())
                .map(|e| e.eq_ignore_ascii_case("vhdx"))
                .unwrap_or(false)
            {
                if let Ok(canon) = fs::canonicalize(&p) {
                    out.insert(canon);
                } else {
                    out.insert(p);
                }
            }
        }
    }
}

fn values_to_json(vals: &[WslRegValue]) -> Value {
    let items: Vec<Value> = vals
        .iter()
        .map(|v| {
            let val = match &v.data {
                WslRegData::Dword(n) => json!(n),
                WslRegData::Qword(n) => json!(n),
                WslRegData::String(s) => json!(s),
                WslRegData::Bytes(b) => json!({ "bytes_hex": hex::encode(b) }),
            };
            json!([v.name, val, v.value_type])
        })
        .collect();
    Value::Array(items)
}

#[cfg(windows)]
pub fn repair_registration(
    name: &str,
    data_dir: &Path,
    config_dir: &Path,
    allow_orphan_replacement: bool,
) -> Result<Option<RepairOutcome>, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegDeleteKeyW, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW,
        HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_SZ,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let (entries, default_dist) = read_registrations_with_default();
    let matches: Vec<_> = entries
        .into_iter()
        .filter(|e| e.name.as_deref() == Some(name))
        .collect();
    if matches.is_empty() {
        return Ok(None);
    }
    if matches.len() != 1 {
        return Err(format!(
            "Multiple WSL registrations use the owned name; preserve them for recovery: {}",
            name
        ));
    }
    let entry = &matches[0];
    if entry.base.as_deref().map(|s| !s.is_empty()).unwrap_or(false) {
        return Ok(None);
    }
    if entry.version != 2 {
        return Err(format!(
            "The owned WSL registration has no BasePath and is not a verified WSL2 entry: {}",
            name
        ));
    }
    let disk_name = &entry.disk_name;
    if disk_name.is_empty()
        || Path::new(disk_name)
            .file_name()
            .and_then(|s| s.to_str())
            != Some(disk_name.as_str())
    {
        return Err("Invalid WSL virtual disk name; registration was not modified".to_string());
    }

    let data = fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let machine = name.strip_prefix("podman-").unwrap_or(name);
    let roots = [
        data.join("machine").join("wsldist"),
        data.join("containers")
            .join("podman")
            .join("machine")
            .join("wsl")
            .join("wsldist"),
    ];
    let mut known = HashSet::new();
    let mut disks = HashSet::new();
    for store in &roots {
        for dir in [store.clone(), store.join(machine), store.join(name)] {
            let candidate = dir.join(disk_name);
            if candidate.is_file() {
                let resolved = fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
                disks.insert(resolved.clone());
                known.insert(resolved);
            } else {
                known.insert(fs::canonicalize(&dir).unwrap_or(dir).join(disk_name));
            }
        }
        if store.exists() {
            collect_vhdx_recursive(store, &mut disks);
        }
    }

    if disks.iter().any(|d| !is_subpath(d, &data, true)) {
        return Err("WSL disk resolves outside the owned data directory; registration was not modified".to_string());
    }
    if disks.len() > 1 || (!disks.is_empty() && !disks.is_subset(&known)) {
        return Err("Existing WSL disks require manual path recovery; all disks and registration were retained".to_string());
    }

    let cfg_parent = fs::canonicalize(config_dir)
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| config_dir.parent().unwrap_or(config_dir).to_path_buf());
    let preserved = cfg_parent.with_file_name(format!(
        "{}.primigenius-preserved",
        cfg_parent.file_name().and_then(|s| s.to_str()).unwrap_or("")
    ));
    if disks.is_empty() && preserved.exists() && !allow_orphan_replacement {
        return Err(format!(
            "Restore the preserved installation before repairing WSL: {}",
            preserved.display()
        ));
    }

    if entry.subkeys > 0 {
        return Err("WSL registration contains additional subkeys; it was retained for recovery".to_string());
    }

    let archive_dir = config_dir.join("registration-recovery");
    fs::create_dir_all(&archive_dir).map_err(|e| e.to_string())?;
    let ts_ns = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let archive_path = archive_dir.join(format!(
        "wsl-{}-{}.json",
        entry.id.trim_matches(|c| c == '{' || c == '}'),
        ts_ns
    ));

    let action = if disks.is_empty() {
        "quarantine-orphan"
    } else {
        "restore-base-path"
    };
    let snapshot = json!({
        "schema": 1,
        "registry_key": format!("{}\\{}", LXSS_SUBKEY, entry.id),
        "distribution": name,
        "values": values_to_json(&entry.values),
        "default_distribution": default_dist.as_ref().map(|d| d.1.clone()),
        "default_type": default_dist.as_ref().map(|d| d.2),
        "action": action,
    });
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&archive_path)
            .map_err(|e| e.to_string())?;
        let text = serde_json::to_string_pretty(&snapshot).map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }

    let (recheck_entries, recheck_default) = read_registrations_with_default();
    if !recheck_entries.iter().any(|e| e.id == entry.id && e.values == entry.values) {
        return Err("WSL registration changed while its backup was written; no repair was applied".to_string());
    }

    let sub = to_wide(LXSS_SUBKEY);
    let mut root: HKEY = std::ptr::null_mut();
    if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_READ | KEY_WRITE, &mut root) }
        != ERROR_SUCCESS
    {
        return Err("Failed to open Lxss registry key".to_string());
    }

    let outcome = if let Some(first_disk) = disks.into_iter().next() {
        let base_dir = first_disk.parent().unwrap_or(&data);
        let base_str = crate::config::resolve_real_path(base_dir)
            .to_string_lossy()
            .into_owned();
        let child_w = to_wide(&entry.id);
        let mut child: HKEY = std::ptr::null_mut();
        if unsafe { RegOpenKeyExW(root, child_w.as_ptr(), 0, KEY_READ | KEY_WRITE, &mut child) }
            != ERROR_SUCCESS
        {
            unsafe { RegCloseKey(root) };
            return Err("Failed to open Lxss child key".to_string());
        }
        let val_name = to_wide("BasePath");
        let val_w = to_wide(&base_str);
        let rc = unsafe {
            RegSetValueExW(
                child,
                val_name.as_ptr(),
                0,
                REG_SZ,
                val_w.as_ptr() as *const u8,
                (val_w.len() * 2) as u32,
            )
        };
        unsafe { RegCloseKey(child) };
        if rc != ERROR_SUCCESS {
            unsafe { RegCloseKey(root) };
            return Err("Failed to set BasePath in registry".to_string());
        }
        RepairOutcome {
            action: "restore-base-path".to_string(),
            archive: archive_path.to_string_lossy().into_owned(),
            was_default: false,
        }
    } else {
        let child_w = to_wide(&entry.id);
        let rc = unsafe { RegDeleteKeyW(root, child_w.as_ptr()) };
        if rc != ERROR_SUCCESS {
            unsafe { RegCloseKey(root) };
            return Err("Failed to delete orphan WSL registration".to_string());
        }
        let mut was_default = recheck_default
            .as_ref()
            .map(|d| d.1 == entry.id)
            .unwrap_or(false);
        if was_default {
            let def_name = to_wide("DefaultDistribution");
            let rc2 = unsafe { RegDeleteValueW(root, def_name.as_ptr()) };
            if rc2 != ERROR_SUCCESS {
                was_default = false;
            }
        }
        RepairOutcome {
            action: "quarantine-orphan".to_string(),
            archive: archive_path.to_string_lossy().into_owned(),
            was_default,
        }
    };

    unsafe { RegCloseKey(root) };
    Ok(Some(outcome))
}

#[cfg(not(windows))]
pub fn repair_registration(
    _name: &str,
    _data_dir: &Path,
    _config_dir: &Path,
    _allow_orphan_replacement: bool,
) -> Result<Option<RepairOutcome>, String> {
    Ok(None)
}
