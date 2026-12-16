use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{norm_case_string, resolve_real_path};

pub const LEGACY: &str = "podman-machine-default";
pub const STABLE: &str = "primigenius-stable";
pub const DEV: &str = "primigenius-dev";
pub const LXSS_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Lxss";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WslRegValue {
    pub name: String,
    pub value_type: u32,
    pub data: WslRegData,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum WslRegData {
    Dword(u32),
    Qword(u64),
    String(String),
    Bytes(Vec<u8>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WslRegistration {
    pub id: String,
    pub name: Option<String>,
    pub base: Option<String>,
    pub disk_name: String,
    pub version: u32,
    pub subkeys: u32,
    pub values: Vec<WslRegValue>,
}

pub fn distro_name(machine: &str) -> String {
    if machine == LEGACY {
        LEGACY.to_string()
    } else {
        format!("podman-{}", machine)
    }
}

pub fn owned_machine(machine: Option<&str>, channel: &str) -> bool {
    let Some(m) = machine else {
        return false;
    };
    let prefix = if channel == "dev" { DEV } else { STABLE };
    if m == prefix {
        return true;
    }
    let pat = format!(r"^{}-(?:[2-9]|[1-9][0-9]+)$", regex::escape(prefix));
    Regex::new(&pat).map(|re| re.is_match(m)).unwrap_or(false)
}

pub fn disk_locations(data_root: &Path, machine: &str) -> Vec<PathBuf> {
    let mut names: Vec<String> = vec![machine.to_string()];
    let d = distro_name(machine);
    if d != machine {
        names.push(d);
    }
    names.sort();

    let mut out = Vec::new();
    for store in [
        data_root.join("machine").join("wsldist"),
        data_root
            .join("containers")
            .join("podman")
            .join("machine")
            .join("wsl")
            .join("wsldist"),
    ] {
        out.push(store.clone());
        for nm in &names {
            out.push(store.join(nm));
        }
    }
    for nm in &names {
        out.push(
            data_root
                .join("containers")
                .join("podman")
                .join("machine")
                .join("wsl")
                .join(nm),
        );
    }
    out
}

pub fn host_path(value: &str) -> PathBuf {
    let mut s = value.to_string();
    if cfg!(windows) && s.starts_with(r"\\?\") {
        if s.len() >= 8 && s[4..8].eq_ignore_ascii_case(r"UNC\") {
            s = format!(r"\\{}", &s[8..]);
        } else {
            s = s[4..].to_string();
        }
    }
    resolve_real_path(Path::new(&s))
}

pub fn same_path(left: &Path, right: &Path) -> bool {
    norm_case_string(left) == norm_case_string(right)
}

pub fn within_path(path: &Path, root: &Path) -> bool {
    crate::config::is_subpath(path, root, true)
}

#[cfg(windows)]
pub fn read_registrations_with_default() -> (Vec<WslRegistration>, Option<(String, String, u32)>) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegEnumValueW, RegOpenKeyExW, RegQueryInfoKeyW,
        RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_DWORD, REG_EXPAND_SZ,
        REG_QWORD, REG_SZ,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn decode_wide_z(buf: &[u8]) -> String {
        let u16s: Vec<u16> = buf
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let end = u16s.iter().position(|&c| c == 0).unwrap_or(u16s.len());
        String::from_utf16_lossy(&u16s[..end])
    }

    let mut root: HKEY = std::ptr::null_mut();
    let sub = to_wide(LXSS_SUBKEY);
    let rc = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_READ, &mut root) };
    if rc != ERROR_SUCCESS {
        return (Vec::new(), None);
    }

    let mut default_dist: Option<(String, String, u32)> = None;
    {
        let vname = to_wide("DefaultDistribution");
        let mut dtype = 0u32;
        let mut buf = vec![0u8; 512];
        let mut blen = buf.len() as u32;
        let drc = unsafe {
            RegQueryValueExW(
                root,
                vname.as_ptr(),
                std::ptr::null_mut(),
                &mut dtype,
                buf.as_mut_ptr(),
                &mut blen,
            )
        };
        if drc == ERROR_SUCCESS {
            let s = decode_wide_z(&buf[..blen as usize]);
            default_dist = Some(("DefaultDistribution".to_string(), s, dtype));
        }
    }

    let mut subkey_count = 0u32;
    unsafe {
        RegQueryInfoKeyW(
            root,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut subkey_count,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        );
    }

    let mut out = Vec::new();
    for idx in 0..subkey_count {
        let mut name_buf = [0u16; 256];
        let mut name_len = name_buf.len() as u32;
        let erc = unsafe {
            RegEnumKeyExW(
                root,
                idx,
                name_buf.as_mut_ptr(),
                &mut name_len,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if erc != ERROR_SUCCESS {
            continue;
        }
        let child_id = String::from_utf16_lossy(&name_buf[..name_len as usize]);
        let child_wide = to_wide(&child_id);
        let mut child: HKEY = std::ptr::null_mut();
        if unsafe { RegOpenKeyExW(root, child_wide.as_ptr(), 0, KEY_READ, &mut child) }
            != ERROR_SUCCESS
        {
            continue;
        }

        let mut c_subkeys = 0u32;
        let mut c_values = 0u32;
        unsafe {
            RegQueryInfoKeyW(
                child,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut c_subkeys,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut c_values,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            );
        }

        let mut values = Vec::new();
        let mut dist_name: Option<String> = None;
        let mut base_path: Option<String> = None;
        let mut disk_name = "ext4.vhdx".to_string();
        let mut version = 2u32;

        for vidx in 0..c_values {
            let mut vname = [0u16; 256];
            let mut vname_len = vname.len() as u32;
            let mut vtype = 0u32;
            let mut data = vec![0u8; 4096];
            let mut data_len = data.len() as u32;
            let vrc = unsafe {
                RegEnumValueW(
                    child,
                    vidx,
                    vname.as_mut_ptr(),
                    &mut vname_len,
                    std::ptr::null_mut(),
                    &mut vtype,
                    data.as_mut_ptr(),
                    &mut data_len,
                )
            };
            if vrc != ERROR_SUCCESS {
                continue;
            }
            let key = String::from_utf16_lossy(&vname[..vname_len as usize]);
            let slice = &data[..data_len as usize];
            let reg_val = if vtype == REG_DWORD && slice.len() >= 4 {
                WslRegData::Dword(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
            } else if vtype == REG_QWORD && slice.len() >= 8 {
                WslRegData::Qword(u64::from_le_bytes(slice[..8].try_into().unwrap()))
            } else if vtype == REG_SZ || vtype == REG_EXPAND_SZ {
                WslRegData::String(decode_wide_z(slice))
            } else {
                WslRegData::Bytes(slice.to_vec())
            };

            match key.as_str() {
                "DistributionName" => {
                    if let WslRegData::String(ref s) = reg_val {
                        dist_name = Some(s.clone());
                    }
                }
                "BasePath" => {
                    if let WslRegData::String(ref s) = reg_val {
                        base_path = Some(s.clone());
                    }
                }
                "VhdFileName" => {
                    if let WslRegData::String(ref s) = reg_val {
                        disk_name = s.clone();
                    }
                }
                "Version" => {
                    if let WslRegData::Dword(v) = reg_val {
                        version = v;
                    }
                }
                _ => {}
            }
            values.push(WslRegValue {
                name: key,
                value_type: vtype,
                data: reg_val,
            });
        }

        unsafe {
            RegCloseKey(child);
        }

        out.push(WslRegistration {
            id: child_id,
            name: dist_name,
            base: base_path,
            disk_name,
            version,
            subkeys: c_subkeys,
            values,
        });
    }

    unsafe {
        RegCloseKey(root);
    }
    (out, default_dist)
}

#[cfg(not(windows))]
pub fn read_registrations_with_default() -> (Vec<WslRegistration>, Option<(String, String, u32)>) {
    (Vec::new(), None)
}

pub fn read_registrations() -> Vec<WslRegistration> {
    read_registrations_with_default().0
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum DiskStatus {
    Ready,
    Empty,
    Missing,
    Unavailable,
    Inaccessible,
    MissingBase,
    UnsupportedWslVersion,
}

fn disk_status(path: &Path) -> DiskStatus {
    match fs::metadata(path) {
        Ok(meta) => {
            if !meta.is_file() {
                DiskStatus::Unavailable
            } else if meta.len() > 0 {
                DiskStatus::Ready
            } else {
                DiskStatus::Empty
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => DiskStatus::Missing,
        Err(_) => DiskStatus::Inaccessible,
    }
}

fn registered_root(base: &str, machine: &str, known_root: &Path) -> Option<PathBuf> {
    if base.is_empty() || !Path::new(base).is_absolute() {
        return None;
    }
    let base_path = host_path(base);
    if within_path(&base_path, known_root) {
        return Some(known_root.to_path_buf());
    }
    for root in base_path.ancestors().skip(1) {
        if !disk_locations(root, machine)
            .iter()
            .any(|cand| same_path(&base_path, cand))
        {
            continue;
        }
        let parent = root.parent().unwrap_or(root);
        let config = parent.join(if machine == DEV {
            "podman-config-dev"
        } else {
            "podman-config"
        });
        if owned_machine(Some(machine), "stable") || owned_machine(Some(machine), "dev") {
            return Some(root.to_path_buf());
        }
        if root
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.eq_ignore_ascii_case("podman-data"))
            .unwrap_or(false)
            && config.is_dir()
        {
            return Some(root.to_path_buf());
        }
        let metadata = config.join("machine-runtime.json");
        if metadata.is_file() {
            if let Ok(raw) = fs::read_to_string(&metadata) {
                let trimmed = raw.trim_start_matches('\u{FEFF}');
                if let Ok(saved) = serde_json::from_str::<Value>(trimmed) {
                    if saved.get("machine_name").and_then(Value::as_str) == Some(machine) {
                        if let Some(dd) = saved.get("data_dir").and_then(Value::as_str) {
                            if !dd.is_empty() && same_path(Path::new(dd), root) {
                                return Some(root.to_path_buf());
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

fn unused_runtime_root(data_root: &Path, machine: &str) -> PathBuf {
    let base = data_root.join("runtimes").join(machine);
    let mut fresh = base.clone();
    let mut idx = 2usize;
    while fresh.exists()
        && fs::read_dir(&fresh)
            .map(|mut it| it.next().is_some())
            .unwrap_or(false)
    {
        fresh = data_root.join("runtimes").join(format!("{}-{}", machine, idx));
        idx += 1;
    }
    fresh
}

#[derive(Clone, Debug)]
pub struct SelectionPlan {
    pub machine: String,
    pub data_dir: String,
    pub reason: String,
    pub error: String,
    pub pending: bool,
    pub fresh: bool,
}

pub fn select_runtime(
    channel: &str,
    data_root: &Path,
    config_path: &Path,
    registrations_override: Option<&[WslRegistration]>,
) -> SelectionPlan {
    let resolved_root = host_path(&data_root.to_string_lossy());
    let mut preferred = if channel == "dev" { DEV } else { STABLE }.to_string();
    let mut plan = SelectionPlan {
        machine: preferred.clone(),
        data_dir: resolved_root.to_string_lossy().into_owned(),
        reason: format!("new {} install", channel),
        error: String::new(),
        pending: true,
        fresh: false,
    };

    let run = (|| -> Result<SelectionPlan, String> {
        let saved: Value = if config_path.is_file() {
            let raw = fs::read_to_string(config_path).map_err(|e| e.to_string())?;
            let stripped = raw.trim_start_matches('\u{FEFF}');
            let parsed: Value = serde_json::from_str(stripped).map_err(|e| e.to_string())?;
            if !parsed.is_object() {
                return Err(format!(
                    "Runtime selection configuration must be an object: {}",
                    config_path.display()
                ));
            }
            if parsed.get("channel").and_then(Value::as_str) == Some(channel) {
                parsed
            } else {
                Value::Object(Default::default())
            }
        } else {
            Value::Object(Default::default())
        };

        let mut persisted = saved
            .get("machine_name")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let mut supported: Vec<String> = if channel == "dev" {
            vec![DEV.to_string()]
        } else {
            vec![LEGACY.to_string(), STABLE.to_string()]
        };

        if !(owned_machine(persisted.as_deref(), channel)
            || (channel == "stable" && persisted.as_deref() == Some(LEGACY)))
        {
            persisted = None;
        }
        if let Some(ref p) = persisted {
            preferred = p.clone();
            plan.machine = preferred.clone();
            plan.reason = format!("persisted {} selection", channel);
        }

        let owned_entries;
        let entries: &[WslRegistration] = match registrations_override {
            Some(s) => s,
            None => {
                owned_entries = read_registrations();
                &owned_entries
            }
        };

        let mut extra_names: Vec<String> = Vec::new();
        if let Some(ref p) = persisted {
            extra_names.push(p.clone());
        }
        for e in entries {
            if let Some(ref nm) = e.name {
                extra_names.push(nm.strip_prefix("podman-").unwrap_or(nm).to_string());
            }
        }
        for name in extra_names {
            if owned_machine(Some(&name), channel) && !supported.contains(&name) {
                supported.push(name);
            }
        }

        struct Candidate {
            root: PathBuf,
            disk: Option<PathBuf>,
            status: DiskStatus,
            local: Vec<PathBuf>,
        }
        let mut candidates: std::collections::HashMap<String, Candidate> =
            std::collections::HashMap::new();
        let mut unregistered: Vec<PathBuf> = Vec::new();

        for machine in &supported {
            let dname = distro_name(machine);
            let matches: Vec<&WslRegistration> = entries
                .iter()
                .filter(|e| e.name.as_deref() == Some(dname.as_str()))
                .collect();
            if matches.len() > 1 {
                return Err(format!(
                    "Multiple WSL registrations use {}; all registrations were preserved",
                    dname
                ));
            }
            let entry = matches.first().copied();
            let disk_name = entry
                .map(|e| e.disk_name.clone())
                .unwrap_or_else(|| "ext4.vhdx".to_string());
            if disk_name.is_empty()
                || Path::new(&disk_name)
                    .file_name()
                    .and_then(|s| s.to_str())
                    != Some(disk_name.as_str())
            {
                return Err(format!("Invalid WSL disk filename for {}", dname));
            }

            let base = entry.and_then(|e| e.base.as_deref());
            let mut root = base.and_then(|b| registered_root(b, machine, &resolved_root));
            if entry.is_some() && machine != LEGACY && root.is_none() {
                root = Some(resolved_root.clone());
            }

            let mut local = Vec::new();
            for dir in disk_locations(&resolved_root, machine) {
                let disk = dir.join(&disk_name);
                if matches!(disk_status(&disk), DiskStatus::Ready | DiskStatus::Empty) {
                    local.push(disk);
                }
            }

            if let Some(ent) = entry {
                if root.is_some() || persisted.as_deref() == Some(machine) || !local.is_empty() {
                    if base.is_some() && root.is_none() {
                        unregistered.extend(local);
                        continue;
                    }
                    let chosen_root = root.unwrap_or_else(|| resolved_root.clone());
                    let disk = base.map(|b| PathBuf::from(b).join(&disk_name));
                    let mut status = match &disk {
                        Some(d) => disk_status(d),
                        None => DiskStatus::MissingBase,
                    };
                    if ent.version != 2 {
                        status = DiskStatus::UnsupportedWslVersion;
                    }
                    candidates.insert(
                        machine.clone(),
                        Candidate {
                            root: chosen_root,
                            disk,
                            status,
                            local,
                        },
                    );
                }
            } else if !local.is_empty() {
                unregistered.extend(local);
            }
        }

        if let Some(selected) = candidates.get(&preferred) {
            if selected.status == DiskStatus::Ready {
                plan.data_dir = selected.root.to_string_lossy().into_owned();
                plan.reason = format!("verified existing {}", preferred);
                plan.pending = false;
                return Ok(plan.clone());
            }
            if matches!(
                selected.status,
                DiskStatus::Inaccessible
                    | DiskStatus::Unavailable
                    | DiskStatus::UnsupportedWslVersion
                    | DiskStatus::Empty
            ) {
                let status_str = match selected.status {
                    DiskStatus::Inaccessible => "inaccessible",
                    DiskStatus::Unavailable => "unavailable",
                    DiskStatus::UnsupportedWslVersion => "unsupported-wsl-version",
                    DiskStatus::Empty => "empty",
                    _ => "unknown",
                };
                let dstr = selected
                    .disk
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "None".to_string());
                return Err(format!(
                    "The selected runtime storage is {}: {}. Its selection was preserved; no alternate environment was opened.",
                    status_str, dstr
                ));
            }
        }

        let alternatives: Vec<&String> = supported
            .iter()
            .filter(|nm| *nm != &preferred)
            .filter(|nm| {
                candidates
                    .get(*nm)
                    .map(|c| c.status == DiskStatus::Ready)
                    .unwrap_or(false)
            })
            .collect();
        if alternatives.len() == 1 {
            let nm = alternatives[0];
            let cand = &candidates[nm];
            plan.machine = nm.clone();
            plan.data_dir = cand.root.to_string_lossy().into_owned();
            plan.reason = format!(
                "recovered existing {} (previous selection: {})",
                nm, preferred
            );
            plan.pending = false;
            return Ok(plan.clone());
        }

        if let Some(selected) = candidates.get(&preferred) {
            if selected.status == DiskStatus::MissingBase {
                let pending = selected.local.is_empty();
                let mut r = selected.root.clone();
                let target = r.join("machine").join("wsldist");
                if pending
                    && target.exists()
                    && fs::read_dir(&target)
                        .map(|mut it| it.next().is_some())
                        .unwrap_or(false)
                {
                    r = unused_runtime_root(&r, &preferred);
                }
                plan.data_dir = r.to_string_lossy().into_owned();
                plan.reason = "existing registration needs BasePath recovery".to_string();
                plan.pending = pending;
                plan.fresh = pending;
                return Ok(plan.clone());
            }
        }

        let cfg_parent = config_path.parent().and_then(|p| p.parent()).unwrap_or(Path::new("."));
        let preserved = cfg_parent.with_file_name(format!(
            "{}.primigenius-preserved",
            cfg_parent.file_name().and_then(|s| s.to_str()).unwrap_or("")
        ));
        let canonical = if channel == "dev" { DEV } else { STABLE };
        let used: HashSet<String> = entries
            .iter()
            .filter_map(|e| e.name.as_ref().map(|s| s.to_lowercase()))
            .collect();
        let prov_pending = saved.get("provisioning_pending").and_then(Value::as_bool) == Some(true);
        let mut machine = if owned_machine(persisted.as_deref(), channel) && prov_pending {
            persisted.clone().unwrap()
        } else {
            canonical.to_string()
        };
        let mut suffix = 2usize;
        while used.contains(&distro_name(&machine).to_lowercase()) {
            machine = format!("{}-{}", canonical, suffix);
            suffix += 1;
        }

        let mut chosen_data_root = resolved_root.clone();
        // If an anchor drive disappears, fall back beside install dir
        if let Some(anchor) = chosen_data_root.ancestors().last() {
            if !anchor.exists() {
                chosen_data_root = cfg_parent.join(if channel == "dev" {
                    "podman-data-dev"
                } else {
                    "podman-data"
                });
            }
        }

        let target = chosen_data_root.join("machine").join("wsldist");
        let pending_same = prov_pending && persisted.as_deref() == Some(machine.as_str());
        let target_nonempty = target.exists()
            && fs::read_dir(&target)
                .map(|mut it| it.next().is_some())
                .unwrap_or(false);
        if ((machine != canonical || preserved.exists()) && !pending_same)
            || !unregistered.is_empty()
            || target_nonempty
        {
            chosen_data_root = unused_runtime_root(&chosen_data_root, &machine);
        }

        let fresh = !candidates.is_empty()
            || !unregistered.is_empty()
            || preserved.exists()
            || (persisted.is_some() && !prov_pending);

        plan.machine = machine.clone();
        plan.data_dir = chosen_data_root.to_string_lossy().into_owned();
        plan.pending = true;
        plan.fresh = fresh;
        plan.reason = if fresh {
            format!("Previous runtime unavailable; automatically creating {}", machine)
        } else {
            format!("new {} install: {}", channel, machine)
        };
        Ok(plan.clone())
    })();

    match run {
        Ok(p) => p,
        Err(err) => {
            plan.error = format!("Runtime storage discovery needs attention: {}", err);
            plan
        }
    }
}
