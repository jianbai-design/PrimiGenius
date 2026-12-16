use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::config::resolve_real_path;
use crate::runtime_selection::{
    disk_locations, distro_name, host_path, owned_machine, read_registrations_with_default,
    same_path, within_path, WslRegData, WslRegValue, WslRegistration, LEGACY, LXSS_SUBKEY, STABLE,
};

#[derive(Clone, Debug)]
pub struct RemovalPlan {
    pub entry: Option<WslRegistration>,
    pub base: Option<PathBuf>,
    pub locations: Vec<PathBuf>,
    pub disk_name: String,
    pub data: PathBuf,
    pub config: PathBuf,
    pub saved_bytes: Option<Vec<u8>>,
}

fn plain_path(path: &Path) -> Result<PathBuf, String> {
    let hp = host_path(&path.to_string_lossy());
    let resolved = resolve_real_path(&hp);
    if !same_path(&hp, &resolved) {
        return Err(format!("Linked runtime paths were preserved: {}", hp.display()));
    }
    Ok(hp)
}

fn collect_vhdx_under(dir: &Path, out: &mut HashSet<PathBuf>) -> Result<(), String> {
    let Ok(rd) = fs::read_dir(dir) else {
        return Ok(());
    };
    for ent in rd.flatten() {
        let p = ent.path();
        if p.is_dir() {
            collect_vhdx_under(&p, out)?;
        } else if p.is_file()
            && p.extension()
                .and_then(|s| s.to_str())
                .map(|e| e.eq_ignore_ascii_case("vhdx"))
                .unwrap_or(false)
        {
            out.insert(plain_path(&p)?);
        }
    }
    Ok(())
}

pub fn removal_plan(install_dir: &Path, entries: &[WslRegistration]) -> Result<Option<RemovalPlan>, String> {
    let install = plain_path(install_dir)?;
    let config = install.join("podman-config").join("machine-runtime.json");
    let saved_bytes = if config.is_file() {
        Some(fs::read(&config).map_err(|e| e.to_string())?)
    } else {
        None
    };

    let saved: Value = match &saved_bytes {
        Some(bytes) => {
            let text = std::str::from_utf8(bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes))
                .map_err(|_| "Invalid runtime selection; no environment was removed".to_string())?;
            let val: Value = serde_json::from_str(text)
                .map_err(|_| "Invalid runtime selection; no environment was removed".to_string())?;
            if !val.is_object() {
                return Err("Invalid runtime selection; no environment was removed".to_string());
            }
            val
        }
        None => json!({}),
    };

    let machine = saved
        .get("machine_name")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    if saved_bytes.is_some() && saved.as_object().map(|m| !m.is_empty()).unwrap_or(false) {
        let ch_ok = saved.get("channel").and_then(Value::as_str) == Some("stable");
        let mach_ok = machine.as_deref() == Some(LEGACY) || owned_machine(machine.as_deref(), "stable");
        let dist_ok = machine
            .as_deref()
            .map(|m| saved.get("wsl_distro_name").and_then(Value::as_str) == Some(&distro_name(m)))
            .unwrap_or(false);
        if !ch_ok || !mach_ok || !dist_ok {
            return Err("Runtime selection does not identify an owned stable/legacy environment".to_string());
        }
    }

    let default_data = install.join("podman-data").to_string_lossy().into_owned();
    let data_str = saved
        .get("data_dir")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_data);
    if !Path::new(data_str).is_absolute() {
        return Err("Invalid runtime data directory".to_string());
    }
    let data = plain_path(Path::new(data_str))?;
    if data.parent().is_none()
        || data.parent() == Some(data.as_path())
        || same_path(&data, &install)
        || data
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.eq_ignore_ascii_case("podman-data-dev"))
            .unwrap_or(false)
    {
        return Err("Unsafe runtime data directory; it was preserved".to_string());
    }

    let mut supported = vec![LEGACY.to_string(), STABLE.to_string()];
    if let Some(ref m) = machine {
        if owned_machine(Some(m.as_str()), "stable") && !supported.contains(m) {
            supported.push(m.clone());
        }
    }

    let mut eligible: Vec<RemovalPlan> = Vec::new();
    for owned in supported {
        let dname = distro_name(&owned);
        if let Some(ref m) = machine {
            if &owned != m {
                continue;
            }
        }
        let matches: Vec<&WslRegistration> = entries
            .iter()
            .filter(|e| e.name.as_deref() == Some(dname.as_str()))
            .collect();
        if matches.len() > 1 {
            return Err(format!("Duplicate WSL registrations were preserved: {}", dname));
        }
        if matches.is_empty() {
            if machine.is_some() {
                let mut existing_disks = HashSet::new();
                if data.exists() {
                    collect_vhdx_under(&data, &mut existing_disks)?;
                }
                if !existing_disks.is_empty() {
                    return Err("Selected WSL registration is unavailable for this Windows user; existing disks were preserved".to_string());
                }
                eligible.push(RemovalPlan {
                    entry: None,
                    base: None,
                    locations: Vec::new(),
                    disk_name: "ext4.vhdx".to_string(),
                    data: data.clone(),
                    config: config.clone(),
                    saved_bytes: saved_bytes.clone(),
                });
            }
            continue;
        }

        let entry = matches[0].clone();
        let locations = disk_locations(&data, &owned);
        let base_opt = match entry.base.as_deref() {
            Some(b) if !b.is_empty() => {
                if !Path::new(b).is_absolute() {
                    return Err("Invalid WSL BasePath; registration was preserved".to_string());
                }
                let base_p = plain_path(Path::new(b))?;
                if !locations.iter().any(|loc| same_path(&base_p, loc)) {
                    if machine.is_some() {
                        return Err(format!(
                            "Selected WSL storage is outside this installation: {}",
                            base_p.display()
                        ));
                    }
                    continue;
                }
                Some(base_p)
            }
            _ => {
                if machine.is_none() {
                    if owned_machine(Some(&owned), "stable") {
                        return Err("Cannot attribute a pathless WSL registration without installation metadata".to_string());
                    }
                    continue;
                }
                None
            }
        };

        if entry.subkeys > 0 || entry.version != 2 {
            return Err("Unexpected WSL registration structure; it was preserved".to_string());
        }
        let disk_name = entry.disk_name.clone();
        if disk_name.is_empty()
            || Path::new(&disk_name)
                .file_name()
                .and_then(|s| s.to_str())
                != Some(disk_name.as_str())
        {
            return Err("Invalid WSL virtual disk filename".to_string());
        }
        if let Some(ref b) = base_opt {
            plain_path(&b.join(&disk_name))?;
            for other in entries {
                if other.id != entry.id {
                    if let Some(ref ob) = other.base {
                        if !ob.is_empty() {
                            let ob_p = Path::new(ob);
                            if within_path(b, ob_p) || within_path(ob_p, b) {
                                return Err("WSL storage overlaps another distribution; all environments were preserved".to_string());
                            }
                        }
                    }
                }
            }
        }

        eligible.push(RemovalPlan {
            entry: Some(entry),
            base: base_opt,
            locations,
            disk_name,
            data: data.clone(),
            config: config.clone(),
            saved_bytes: saved_bytes.clone(),
        });
    }

    if eligible.len() > 1 {
        return Err("Multiple owned environments require an explicit saved selection".to_string());
    }
    Ok(eligible.into_iter().next())
}

fn prepare_reinstall(plan: &RemovalPlan, archive: &Path) -> Result<(), String> {
    let Some(ref saved_bytes) = plan.saved_bytes else {
        return Ok(());
    };
    let current = fs::read(&plan.config).map_err(|e| e.to_string())?;
    if &current != saved_bytes {
        return Err("Runtime was removed, but its selection changed; program files were preserved".to_string());
    }

    let stem = archive.file_stem().and_then(|s| s.to_str()).unwrap_or("uninstall");
    let sel_archive = archive.with_file_name(format!("{}-selection.json", stem));
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&sel_archive)
            .map_err(|e| e.to_string())?;
        f.write_all(saved_bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }

    let text = std::str::from_utf8(saved_bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(saved_bytes))
        .map_err(|e| e.to_string())?;
    let mut settings: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    if let Some(obj) = settings.as_object_mut() {
        obj.insert("provisioning_pending".into(), Value::Bool(true));
        obj.insert(
            "selection_reason".into(),
            Value::String("runtime removed during uninstall".to_string()),
        );
    }

    let parent = plan.config.parent().unwrap_or(Path::new("."));
    let tmp = parent.join(format!(
        "uninstall-selection-{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let serialized = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        f.write_all(serialized.as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    let res = fs::rename(&tmp, &plan.config).map_err(|e| e.to_string());
    if tmp.exists() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

fn values_to_json(vals: &[WslRegValue]) -> Value {
    let arr: Vec<Value> = vals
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
    Value::Array(arr)
}

#[cfg(windows)]
pub fn remove_runtime(install_dir: &Path) -> Result<String, String> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegDeleteKeyW, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_SZ,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let (entries, default_dist) = read_registrations_with_default();
    let Some(plan) = removal_plan(install_dir, &entries)? else {
        return Ok("No registered runtime belongs to this installation.".to_string());
    };

    let Some(ref entry) = plan.entry else {
        let backup = plan.config.parent().unwrap().join("registration-recovery");
        fs::create_dir_all(&backup).map_err(|e| e.to_string())?;
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        prepare_reinstall(&plan, &backup.join(format!("uninstall-absent-{}.json", ts)))?;
        return Ok(
            "The owned runtime is already unregistered; storage preferences were retained for reinstall."
                .to_string(),
        );
    };

    let dname = entry.name.clone().unwrap_or_default();
    let mut base = plan.base.clone();
    if base.is_none() {
        let mut disks = HashSet::new();
        let known: HashSet<PathBuf> = plan
            .locations
            .iter()
            .filter_map(|loc| plain_path(&loc.join(&plan.disk_name)).ok())
            .collect();
        for dir in [plan.data.join("machine"), plan.data.join("containers")] {
            if dir.exists() {
                collect_vhdx_under(&dir, &mut disks)?;
            }
        }
        for k in &known {
            if k.is_file() {
                disks.insert(k.clone());
            }
        }
        if disks.len() > 1 || (!disks.is_empty() && !disks.is_subset(&known)) {
            return Err("Ambiguous runtime disks were preserved; repair their registration first".to_string());
        }
        if let Some(first) = disks.into_iter().next() {
            let bp = first.parent().unwrap_or(&plan.data).to_path_buf();
            for other in &entries {
                if other.id != entry.id {
                    if let Some(ref ob) = other.base {
                        if !ob.is_empty() {
                            let ob_p = Path::new(ob);
                            if within_path(&bp, ob_p) || within_path(ob_p, &bp) {
                                return Err("Recovered storage overlaps another WSL distribution".to_string());
                            }
                        }
                    }
                }
            }
            base = Some(bp);
        } else {
            let install_canon = resolve_real_path(install_dir);
            let preserved = install_canon.with_file_name(format!(
                "{}.primigenius-preserved",
                install_canon
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
            ));
            if preserved.exists() {
                return Err("An installation recovery backup exists; restore it before removing the runtime".to_string());
            }
        }
    }

    let backup = plan.config.parent().unwrap().join("registration-recovery");
    fs::create_dir_all(&backup).map_err(|e| e.to_string())?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let archive = backup.join(format!(
        "uninstall-{}-{}.json",
        entry.id.trim_matches(|c| c == '{' || c == '}'),
        ts
    ));
    let payload = json!({
        "schema": 1,
        "action": "uninstall-runtime",
        "registration": {
            "id": entry.id,
            "values": values_to_json(&entry.values),
            "subkeys": entry.subkeys,
        },
        "default_distribution": default_dist.as_ref().map(|d| (&d.1, d.2)),
    });
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&archive)
            .map_err(|e| e.to_string())?;
        let text = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }

    let (current, current_default) = read_registrations_with_default();
    if current != entries || current_default != default_dist {
        return Err("WSL registrations changed during uninstall; retry after other setup completes".to_string());
    }
    let current_sel = if plan.config.is_file() {
        Some(fs::read(&plan.config).map_err(|e| e.to_string())?)
    } else {
        None
    };
    if current_sel != plan.saved_bytes {
        return Err("Runtime selection changed during uninstall; no environment was removed".to_string());
    }

    if let Some(ref bp) = base {
        if plan.base.is_none() {
            let sub = to_wide(LXSS_SUBKEY);
            let mut root: HKEY = std::ptr::null_mut();
            if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_READ | KEY_WRITE, &mut root) }
                == ERROR_SUCCESS
            {
                let child_w = to_wide(&entry.id);
                let mut key: HKEY = std::ptr::null_mut();
                if unsafe { RegOpenKeyExW(root, child_w.as_ptr(), 0, KEY_READ | KEY_WRITE, &mut key) }
                    == ERROR_SUCCESS
                {
                    let vn = to_wide("BasePath");
                    let vw = to_wide(&bp.to_string_lossy());
                    unsafe {
                        RegSetValueExW(
                            key,
                            vn.as_ptr(),
                            0,
                            REG_SZ,
                            vw.as_ptr() as *const u8,
                            (vw.len() * 2) as u32,
                        );
                        RegCloseKey(key);
                    }
                }
                unsafe { RegCloseKey(root) };
            }
        }
        let sys_dir = if std::env::var_os("PROCESSOR_ARCHITEW6432").is_some() {
            "Sysnative"
        } else {
            "System32"
        };
        let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
        let wsl_exe = PathBuf::from(sys_root).join(sys_dir).join("wsl.exe");
        let output = std::process::Command::new(wsl_exe)
            .args(["--unregister", &dname])
            .creation_flags(0x08000000)
            .output()
            .map_err(|e| e.to_string())?;
        if !output.status.success() {
            return Err("WSL did not finish unregistering the owned distribution; program files were preserved".to_string());
        }
    } else {
        let sub = to_wide(LXSS_SUBKEY);
        let mut root: HKEY = std::ptr::null_mut();
        if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_READ | KEY_WRITE, &mut root) }
            != ERROR_SUCCESS
        {
            return Err("Failed to open Lxss registry key".to_string());
        }
        let child_w = to_wide(&entry.id);
        let rc = unsafe { RegDeleteKeyW(root, child_w.as_ptr()) };
        if rc == ERROR_SUCCESS {
            if let Some(ref def) = default_dist {
                if def.1 == entry.id {
                    let vn = to_wide("DefaultDistribution");
                    unsafe { RegDeleteValueW(root, vn.as_ptr()) };
                }
            }
        }
        unsafe { RegCloseKey(root) };
    }

    let (remaining, after_default) = read_registrations_with_default();
    if remaining
        .iter()
        .any(|it| it.id == entry.id || it.name.as_deref() == Some(dname.as_str()))
    {
        return Err("WSL registration removal was incomplete; program files were preserved".to_string());
    }
    if let Some(ref after_def) = after_default {
        if after_def.1 == entry.id {
            let sub = to_wide(LXSS_SUBKEY);
            let mut root: HKEY = std::ptr::null_mut();
            if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_READ | KEY_WRITE, &mut root) }
                == ERROR_SUCCESS
            {
                let vn = to_wide("DefaultDistribution");
                unsafe {
                    RegDeleteValueW(root, vn.as_ptr());
                    RegCloseKey(root);
                }
            }
        }
    }

    prepare_reinstall(&plan, &archive)?;
    let mut dirs = plan.locations.clone();
    dirs.sort_by(|a, b| b.components().count().cmp(&a.components().count()));
    for dir in dirs {
        let _ = fs::remove_dir(&dir);
    }

    Ok(format!("Removed owned WSL distribution: {}", dname))
}

#[cfg(not(windows))]
pub fn remove_runtime(_install_dir: &Path) -> Result<String, String> {
    Ok("Non-Windows host: skipped".to_string())
}

pub fn run_uninstall_cli(install_dir: &Path) -> i32 {
    let (detail, code) = match remove_runtime(install_dir) {
        Ok(msg) => (msg, 0),
        Err(err) => (err, 2),
    };
    let dest = install_dir.join("podman-config").join("uninstall-result.txt");
    if let Some(parent) = dest.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(&dest, format!("{}\n{}", code, detail));
    code
}
