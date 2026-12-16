use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Duration, Instant, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use serde_json::Value;
use uuid::Uuid;

use crate::cli_binder::posix_shlex_quote;
use crate::podman_manager::PodmanManager;

pub const WSL_ACCEL_ROOT: &str = "/var/lib/primigenius";
pub const CONTAINER_SCRATCH_DIR: &str = "/tmp/pg_scratch";

const MIN_RLIBS_MIRROR_FREE_KB: u64 = 2 * 1024 * 1024;
const MIN_SCRATCH_FREE_KB: u64 = 1 * 1024 * 1024;
const STALE_SCRATCH_MINUTES: u64 = 24 * 60;
const SCRATCH_SPACE_TTL: Duration = Duration::from_secs(60);

fn env_flag(name: &str) -> bool {
    matches!(
        std::env::var(name)
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "1" | "true" | "yes" | "on"
    )
}

pub fn is_safe_pkg_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.starts_with("00LOCK")
        && !name.starts_with('.')
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

fn safe_segment(value: &str, default: &str, limit: usize) -> String {
    let mapped: String = value
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = mapped.trim_matches(|c| matches!(c, '.' | '_' | '-'));
    let chosen = if trimmed.is_empty() { default } else { trimmed };
    chosen.chars().take(limit).collect()
}

fn is_windows_drive_path(path: &Path) -> bool {
    let s = path.to_string_lossy();
    let b = s.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
}

#[cfg(windows)]
pub fn read_wsl_lx_symlink(path: &Path) -> Option<String> {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    use windows_sys::Win32::System::IO::DeviceIoControl;

    let file = OpenOptions::new()
        .access_mode(0)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let handle = file.as_raw_handle() as HANDLE;

    let mut buf = [0u8; 16384];
    let mut bytes_ret: u32 = 0;
    let ok = unsafe {
        DeviceIoControl(
            handle,
            0x0009_00A8, // FSCTL_GET_REPARSE_POINT
            std::ptr::null(),
            0,
            buf.as_mut_ptr() as *mut _,
            buf.len() as u32,
            &mut bytes_ret,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 || bytes_ret < 12 {
        return None;
    }
    let raw = &buf[..bytes_ret as usize];
    let tag = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
    let data_len = u16::from_le_bytes([raw[4], raw[5]]) as usize;
    if tag == 0xA000_001D {
        let end = (8 + data_len).min(raw.len());
        if end > 12 {
            return std::str::from_utf8(&raw[12..end]).ok().map(ToString::to_string);
        }
    }
    None
}

#[cfg(not(windows))]
pub fn read_wsl_lx_symlink(_path: &Path) -> Option<String> {
    None
}

pub fn scan_host_r_libs(host_r_libs_dir: &Path) -> (HashMap<String, (i64, u64)>, String) {
    let mut pkg_map = HashMap::new();
    let mut entries = Vec::new();
    if !host_r_libs_dir.is_dir() {
        return (pkg_map, String::new());
    }
    let Ok(rd) = fs::read_dir(host_r_libs_dir) else {
        return (pkg_map, String::new());
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_safe_pkg_name(&name) {
            continue;
        }
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let Ok(meta) = fs::metadata(p.join("DESCRIPTION")) else {
            continue;
        };
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let mtime_s = (mtime_ns / 1_000_000_000) as i64;
        let size = meta.len();
        pkg_map.insert(name.clone(), (mtime_s, size));
        entries.push(format!("{}:{}:{}", name, mtime_ns, size));
    }
    if entries.is_empty() {
        return (pkg_map, String::new());
    }
    entries.sort();
    let mut hasher = Sha256::new();
    hasher.update(entries.join("\n").as_bytes());
    let digest = hex::encode(hasher.finalize());
    (pkg_map, digest)
}

fn probe_wsl_mirror_hit(mgr: &PodmanManager, mirror_dir: &str, fp: &str) -> bool {
    let q_dst = posix_shlex_quote(mirror_dir);
    let q_fp = posix_shlex_quote(fp);
    let cmd = format!(
        "DST={}\nFP_FILE=\"$DST/.primigenius_sync_fingerprint\"\nif [ ! -f \"$DST/.sync_incomplete\" ] && [ -f \"$FP_FILE\" ] && [ \"$(cat \"$FP_FILE\" 2>/dev/null || true)\" = {} ]; then\n  echo CACHE_HIT\nfi\n",
        q_dst, q_fp
    );
    match mgr.run_wsl(&cmd, Duration::from_secs(5)) {
        Some(res) => res.code == 0 && res.stdout.contains("CACHE_HIT"),
        None => false,
    }
}

async fn sync_r_libs_tar_pipe(
    mgr: &Arc<PodmanManager>,
    host_r_libs_dir: &Path,
    mirror_dir: &str,
    pkg_map: &HashMap<String, (i64, u64)>,
    fp: &str,
) -> (&'static str, usize, f64, String) {
    let t_start = Instant::now();
    let client = mgr.engine_client();

    let existing: HashMap<String, (i64, u64)> = match client
        .rlibs_prep(mirror_dir, fp, MIN_RLIBS_MIRROR_FREE_KB, Duration::from_secs(20))
        .await
    {
        Ok(Some(v)) => {
            let status = v.get("status").and_then(Value::as_str).unwrap_or("");
            if status == "CACHE_HIT" {
                return ("CACHE_HIT", 0, t_start.elapsed().as_secs_f64(), String::new());
            }
            if status == "LOW_SPACE" {
                return ("LOW_SPACE", 0, t_start.elapsed().as_secs_f64(), String::new());
            }
            if status != "READY" {
                return ("FAILED", 0, t_start.elapsed().as_secs_f64(), "unexpected prep response".into());
            }
            let mut map = HashMap::new();
            if let Some(obj) = v.get("existing").and_then(Value::as_object) {
                for (name, arr) in obj {
                    if !is_safe_pkg_name(name) {
                        continue;
                    }
                    let mt = arr.get(0).and_then(Value::as_i64).unwrap_or(-1);
                    let sz = arr.get(1).and_then(Value::as_u64).unwrap_or(u64::MAX);
                    map.insert(name.clone(), (mt, sz));
                }
            }
            map
        }
        Ok(None) | Err(_) => {
            let q_dst = posix_shlex_quote(mirror_dir);
            let q_fp = posix_shlex_quote(fp);
            let q_root = posix_shlex_quote(WSL_ACCEL_ROOT);
            let prep_script = format!(
                "set -eu\nDST={q_dst}\nFP={q_fp}\nFP_FILE=\"$DST/.primigenius_sync_fingerprint\"\nif [ ! -f \"$DST/.sync_incomplete\" ] && [ -f \"$FP_FILE\" ] && [ \"$(cat \"$FP_FILE\" 2>/dev/null || true)\" = \"$FP\" ]; then\n  echo CACHE_HIT\n  exit 0\nfi\nBASE_CHECK={q_root}\n[ -d \"$BASE_CHECK\" ] || BASE_CHECK=\"/\"\nAVAIL_KB=$(LC_ALL=C df -Pk \"$BASE_CHECK\" | awk 'NR==2 {{print $4}}')\nif [ -n \"$AVAIL_KB\" ] && [ \"$AVAIL_KB\" -lt {min_kb} ] 2>/dev/null; then\n  echo LOW_SPACE\n  exit 0\nfi\nif [ -f \"$DST/.sync_incomplete\" ]; then\n  rm -rf \"$DST\"\nfi\nmkdir -p \"$DST\"\nrm -rf \"$DST\"/.tmp_* 2>/dev/null || true\nfor d in \"$DST\"/*; do\n  [ -d \"$d\" ] || continue\n  b=${{d##*/}}\n  if [ -f \"$d/DESCRIPTION\" ]; then\n    sig=$(stat --printf='%Y\\t%s' \"$d/DESCRIPTION\" 2>/dev/null || stat -c '%Y %s' \"$d/DESCRIPTION\" 2>/dev/null | tr ' ' '\\t' || true)\n    if [ -n \"$sig\" ]; then\n      printf \"PKG\\t%s\\t%s\\n\" \"$b\" \"$sig\"\n      continue\n    fi\n  fi\n  printf \"PKG\\t%s\\t-1\\t-1\\n\" \"$b\"\ndone\n",
                q_dst = q_dst,
                q_fp = q_fp,
                q_root = q_root,
                min_kb = MIN_RLIBS_MIRROR_FREE_KB
            );
            let mgr_c = Arc::clone(mgr);
            let Some(res) = tokio::task::spawn_blocking(move || mgr_c.run_wsl(&prep_script, Duration::from_secs(20)))
                .await
                .ok()
                .flatten()
            else {
                return ("FAILED", 0, t_start.elapsed().as_secs_f64(), "timeout".into());
            };
            if res.code != 0 {
                let detail = if !res.stderr.trim().is_empty() {
                    res.stderr.trim().to_string()
                } else if !res.stdout.trim().is_empty() {
                    res.stdout.trim().to_string()
                } else {
                    "prep failed".to_string()
                };
                return ("FAILED", 0, t_start.elapsed().as_secs_f64(), detail);
            }
            if res.stdout.contains("CACHE_HIT") {
                return ("CACHE_HIT", 0, t_start.elapsed().as_secs_f64(), String::new());
            }
            if res.stdout.contains("LOW_SPACE") {
                return ("LOW_SPACE", 0, t_start.elapsed().as_secs_f64(), String::new());
            }
            let mut map = HashMap::new();
            for line in res.stdout.lines() {
                let Some(rest) = line.strip_prefix("PKG\t") else {
                    continue;
                };
                let parts: Vec<&str> = rest.split('\t').collect();
                if parts.len() != 3 {
                    continue;
                }
                let name = parts[0];
                if !is_safe_pkg_name(name) {
                    continue;
                }
                let mt = parts[1].parse::<i64>().unwrap_or(-1);
                let sz = parts[2].parse::<u64>().unwrap_or(u64::MAX);
                map.insert(name.to_string(), (mt, sz));
            }
            map
        }
    };

    let mut to_remove_set: HashSet<String> = existing
        .keys()
        .filter(|n| !pkg_map.contains_key(n.as_str()) && is_safe_pkg_name(n))
        .cloned()
        .collect();
    let mut to_copy: Vec<String> = Vec::new();
    for (name, sig) in pkg_map {
        if !is_safe_pkg_name(name) {
            continue;
        }
        if existing.get(name) != Some(sig) {
            to_copy.push(name.clone());
            if existing.contains_key(name) {
                to_remove_set.insert(name.clone());
            }
        }
    }
    to_copy.sort();
    let mut to_remove: Vec<String> = to_remove_set.into_iter().collect();
    to_remove.sort();

    match client
        .rlibs_pre_mutate(mirror_dir, !to_copy.is_empty(), &to_remove, Duration::from_secs(60))
        .await
    {
        Ok(Some(true)) => {}
        Ok(Some(false)) => {
            return ("FAILED", 0, t_start.elapsed().as_secs_f64(), "failed to prepare mirror state".into());
        }
        Ok(None) | Err(_) => {
            let q_dst = posix_shlex_quote(mirror_dir);
            let mut pre_mut = format!(
                "set -eu\nDST={}\nrm -f \"$DST/.primigenius_sync_fingerprint\"\n",
                q_dst
            );
            if !to_copy.is_empty() {
                pre_mut.push_str("touch \"$DST/.sync_incomplete\"\n");
            }
            let mgr_c = Arc::clone(mgr);
            let Some(res_pre) = tokio::task::spawn_blocking(move || mgr_c.run_wsl(&pre_mut, Duration::from_secs(15)))
                .await
                .ok()
                .flatten()
            else {
                return ("FAILED", 0, t_start.elapsed().as_secs_f64(), "failed to prepare mirror state".into());
            };
            if res_pre.code != 0 {
                return ("FAILED", 0, t_start.elapsed().as_secs_f64(), "failed to prepare mirror state".into());
            }
            for chunk in to_remove.chunks(150) {
                let targets: Vec<String> = chunk
                    .iter()
                    .map(|n| posix_shlex_quote(&format!("{}/{}", mirror_dir, n)))
                    .collect();
                let rm_cmd = format!("rm -rf -- {}", targets.join(" "));
                let mgr_c = Arc::clone(mgr);
                let res_rm = tokio::task::spawn_blocking(move || mgr_c.run_wsl(&rm_cmd, Duration::from_secs(60)))
                    .await
                    .ok()
                    .flatten();
                match res_rm {
                    Some(r) if r.code == 0 => {}
                    _ => {
                        return ("FAILED", 0, t_start.elapsed().as_secs_f64(), "failed to remove stale packages".into());
                    }
                }
            }
        }
    }

    let copied_count = to_copy.len();
    if !to_copy.is_empty() {
        let distro = mgr.wsl_distro_name();
        if distro.is_empty() {
            return ("FAILED", 0, t_start.elapsed().as_secs_f64(), "missing wsl distro name".into());
        }
        let q_dst = posix_shlex_quote(mirror_dir);
        let host_dir = host_r_libs_dir.to_path_buf();
        let to_copy_c = to_copy.clone();
        let pipe_res = tokio::task::spawn_blocking(move || -> Result<(), String> {
            let remote_cmd = format!(
                "set -eu; mkdir -p {q}; tar --no-same-owner -xf - -C {q}",
                q = q_dst
            );
            let mut cmd = std::process::Command::new("wsl");
            cmd.args(["-d", &distro, "-u", "root", "--exec", "/bin/bash", "-c", &remote_cmd])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000 | 0x0000_0200);
            }
            let mut child = cmd
                .spawn()
                .map_err(|_| "failed to spawn wsl tar receiver".to_string())?;
            let stdin = child.stdin.take();
            let mut stream_err: Option<String> = None;
            if let Some(stdin) = stdin {
                let mut builder = tar::Builder::new(stdin);
                for pkg_name in &to_copy_c {
                    let pkg_root = host_dir.join(pkg_name);
                    if !pkg_root.is_dir() {
                        continue;
                    }
                    if let Err(e) = append_dir_to_tar(&mut builder, &host_dir, &pkg_root) {
                        stream_err = Some(e);
                        break;
                    }
                }
                if let Err(e) = builder.finish() {
                    if stream_err.is_none() {
                        stream_err = Some(e.to_string());
                    }
                }
                if let Ok(mut inner) = builder.into_inner() {
                    let _ = inner.flush();
                }
            }
            let out = child.wait_with_output().map_err(|e| e.to_string())?;
            if let Some(err) = stream_err {
                return Err(err);
            }
            if !out.status.success() {
                let err_msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(if err_msg.is_empty() {
                    format!("tar exited with {:?}", out.status.code())
                } else {
                    err_msg
                });
            }
            Ok(())
        })
        .await;
        match pipe_res {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return ("FAILED", 0, t_start.elapsed().as_secs_f64(), e),
            Err(e) => return ("FAILED", 0, t_start.elapsed().as_secs_f64(), e.to_string()),
        }
    }

    match client.rlibs_commit(mirror_dir, fp, Duration::from_secs(15)).await {
        Ok(Some(true)) => ("CACHE_SYNCED", copied_count, t_start.elapsed().as_secs_f64(), String::new()),
        Ok(Some(false)) => ("FAILED", 0, t_start.elapsed().as_secs_f64(), "failed to write sync fingerprint".into()),
        Ok(None) | Err(_) => {
            let q_dst = posix_shlex_quote(mirror_dir);
            let q_fp = posix_shlex_quote(fp);
            let commit_script = format!(
                "set -eu\nDST={q_dst}\nrm -f \"$DST/.sync_incomplete\"\nprintf \"%s\" {q_fp} > \"$DST/.primigenius_sync_fingerprint.tmp\"\nmv \"$DST/.primigenius_sync_fingerprint.tmp\" \"$DST/.primigenius_sync_fingerprint\"\n",
                q_dst = q_dst,
                q_fp = q_fp
            );
            let mgr_c = Arc::clone(mgr);
            match tokio::task::spawn_blocking(move || mgr_c.run_wsl(&commit_script, Duration::from_secs(15)))
                .await
                .ok()
                .flatten()
            {
                Some(r) if r.code == 0 => ("CACHE_SYNCED", copied_count, t_start.elapsed().as_secs_f64(), String::new()),
                _ => ("FAILED", 0, t_start.elapsed().as_secs_f64(), "failed to write sync fingerprint".into()),
            }
        }
    }
}

fn append_dir_to_tar<W: Write>(
    builder: &mut tar::Builder<W>,
    base: &Path,
    dir: &Path,
) -> Result<(), String> {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let rel = cur
            .strip_prefix(base)
            .unwrap_or(&cur)
            .to_string_lossy()
            .replace('\\', "/");
        if let Ok(meta) = fs::metadata(&cur) {
            let mut hdr = tar::Header::new_ustar();
            hdr.set_entry_type(tar::EntryType::Directory);
            hdr.set_mode(0o755);
            hdr.set_uid(0);
            hdr.set_gid(0);
            hdr.set_mtime(
                meta.modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0),
            );
            hdr.set_size(0);
            hdr.set_cksum();
            let dir_name = if rel.ends_with('/') {
                rel.clone()
            } else {
                format!("{}/", rel)
            };
            let _ = builder.append_data(&mut hdr, &dir_name, std::io::empty());
        }
        let Ok(rd) = fs::read_dir(&cur) else {
            continue;
        };
        let mut subdirs = Vec::new();
        let mut files = Vec::new();
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                subdirs.push(p);
            } else if p.is_file() {
                files.push(p);
            }
        }
        subdirs.sort();
        files.sort();
        for fpath in files {
            let rel_f = fpath
                .strip_prefix(base)
                .unwrap_or(&fpath)
                .to_string_lossy()
                .replace('\\', "/");
            let Ok(meta) = fs::symlink_metadata(&fpath) else {
                continue;
            };
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            #[cfg(windows)]
            let is_reparse = {
                use std::os::windows::fs::MetadataExt;
                (meta.file_attributes() & 0x400) != 0
            };
            #[cfg(not(windows))]
            let is_reparse = false;

            if is_reparse {
                if let Some(lx_target) = read_wsl_lx_symlink(&fpath) {
                    let mut hdr = tar::Header::new_ustar();
                    hdr.set_entry_type(tar::EntryType::Symlink);
                    hdr.set_mode(0o777);
                    hdr.set_uid(0);
                    hdr.set_gid(0);
                    hdr.set_mtime(mtime);
                    hdr.set_size(0);
                    let _ = hdr.set_link_name(&lx_target);
                    hdr.set_cksum();
                    builder
                        .append_data(&mut hdr, &rel_f, std::io::empty())
                        .map_err(|e| e.to_string())?;
                    continue;
                }
            }
            let Ok(mut f) = File::open(&fpath) else {
                continue;
            };
            let mut hdr = tar::Header::new_ustar();
            hdr.set_metadata(&meta);
            hdr.set_uid(0);
            hdr.set_gid(0);
            hdr.set_mtime(mtime);
            hdr.set_cksum();
            builder
                .append_data(&mut hdr, &rel_f, &mut f)
                .map_err(|e| e.to_string())?;
        }
        for d in subdirs.into_iter().rev() {
            stack.push(d);
        }
    }
    Ok(())
}

#[derive(Clone, Debug)]
pub struct WslInstallStage {
    pub mirror_dir: String,
    pub distro: String,
    before_wsl_sigs: HashMap<String, (i64, u64)>,
}

fn parse_wsl_stat_sigs_output(stdout: &str) -> HashMap<String, (i64, u64)> {
    let mut map = HashMap::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(3, ':');
        let (Some(mt_s), Some(sz_s), Some(path_s)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let Some(pkg_dir) = path_s.strip_suffix("/DESCRIPTION") else {
            continue;
        };
        let name = pkg_dir.rsplit('/').next().unwrap_or("");
        if !is_safe_pkg_name(name) {
            continue;
        }
        let Ok(mt) = mt_s.parse::<i64>() else {
            continue;
        };
        let Ok(sz) = sz_s.parse::<u64>() else {
            continue;
        };
        map.insert(name.to_string(), (mt, sz));
    }
    map
}

async fn scan_wsl_r_libs_sigs(
    mgr: &Arc<PodmanManager>,
    mirror_dir: &str,
) -> Result<HashMap<String, (i64, u64)>, String> {
    let q_dst = posix_shlex_quote(mirror_dir);
    let script = format!(
        "set -eu\nDST={q_dst}\n[ -d \"$DST\" ] || exit 0\nrm -rf \"$DST\"/00LOCK* \"$DST\"/00new 2>/dev/null || true\nshopt -s nullglob\nfiles=(\"$DST\"/*/DESCRIPTION)\nif [ ${{#files[@]}} -gt 0 ]; then\n  stat -c '%Y:%s:%n' \"${{files[@]}}\" 2>/dev/null || true\nfi\n",
        q_dst = q_dst
    );
    let mgr_c = Arc::clone(mgr);
    let res = tokio::task::spawn_blocking(move || mgr_c.run_wsl(&script, Duration::from_secs(25)))
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "wsl scan timed out".to_string())?;
    if res.code != 0 {
        let detail = res.stderr.trim();
        return Err(if detail.is_empty() {
            format!("wsl scan failed with code {}", res.code)
        } else {
            detail.to_string()
        });
    }
    Ok(parse_wsl_stat_sigs_output(&res.stdout))
}

fn sanitize_tar_pkg_relpath(raw: &Path, allowed_pkgs: &HashSet<&str>) -> Option<(String, PathBuf)> {
    let mut clean = PathBuf::new();
    let mut pkg_root: Option<String> = None;
    for comp in raw.components() {
        match comp {
            Component::CurDir => continue,
            Component::Normal(seg) => {
                let s = seg.to_str()?;
                if s.is_empty() || s.contains('\0') {
                    return None;
                }
                if pkg_root.is_none() {
                    if !allowed_pkgs.contains(s) || !is_safe_pkg_name(s) {
                        return None;
                    }
                    pkg_root = Some(s.to_string());
                }
                clean.push(seg);
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    let pkg = pkg_root?;
    if clean.as_os_str().is_empty() {
        return None;
    }
    Some((pkg, clean))
}

fn resolve_contained_path(root: &Path, base_dir: &Path, target: &str) -> Option<PathBuf> {
    if target.is_empty() || target.starts_with('/') || target.starts_with('\\') {
        return None;
    }
    let mut parts: Vec<String> = Vec::new();
    if let Ok(rel_base) = base_dir.strip_prefix(root) {
        for comp in rel_base.components() {
            if let Component::Normal(seg) = comp {
                parts.push(seg.to_string_lossy().into_owned());
            }
        }
    } else {
        return None;
    }
    for comp in Path::new(target).components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => parts.push(seg.to_string_lossy().into_owned()),
            Component::ParentDir => {
                if parts.is_empty() {
                    return None;
                }
                parts.pop();
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    let mut out = root.to_path_buf();
    for seg in parts {
        out.push(seg);
    }
    Some(out)
}

fn copy_dir_recursive_safe(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("create dir {}: {}", dst.display(), e))?;
    let rd = fs::read_dir(src).map_err(|e| format!("read dir {}: {}", src.display(), e))?;
    for entry in rd.flatten() {
        let sp = entry.path();
        let dp = dst.join(entry.file_name());
        let Ok(meta) = fs::symlink_metadata(&sp) else {
            continue;
        };
        if meta.is_dir() {
            copy_dir_recursive_safe(&sp, &dp)?;
        } else if meta.is_file() {
            fs::copy(&sp, &dp).map_err(|e| format!("copy {} -> {}: {}", sp.display(), dp.display(), e))?;
        }
    }
    Ok(())
}

fn rename_with_retry(src: &Path, dst: &Path) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 0..4 {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = e.to_string();
                if attempt < 3 {
                    std::thread::sleep(Duration::from_millis(120 * (attempt + 1) as u64));
                }
            }
        }
    }
    Err(format!("rename {} -> {} failed: {}", src.display(), dst.display(), last_err))
}

fn extract_tar_stream_to_stage<R: Read>(
    reader: R,
    stage_root: &Path,
    changed_pkgs: &[String],
) -> Result<(), String> {
    let allowed: HashSet<&str> = changed_pkgs.iter().map(String::as_str).collect();
    let mut archive = tar::Archive::new(reader);
    let mut deferred_hardlinks: Vec<(String, PathBuf, String)> = Vec::new();
    let mut deferred_symlinks: Vec<(String, PathBuf, String)> = Vec::new();

    let entries = archive
        .entries()
        .map_err(|e| format!("read tar entries failed: {}", e))?;
    for entry_res in entries {
        let mut entry = entry_res.map_err(|e| format!("read tar entry failed: {}", e))?;
        let raw_path = entry
            .path()
            .map_err(|e| format!("read tar entry path failed: {}", e))?
            .into_owned();
        let Some((pkg_name, safe_rel)) = sanitize_tar_pkg_relpath(&raw_path, &allowed) else {
            continue;
        };
        let dest = stage_root.join(&safe_rel);
        let etype = entry.header().entry_type();
        let mtime_secs = entry.header().mtime().ok();

        match etype {
            tar::EntryType::Directory => {
                fs::create_dir_all(&dest)
                    .map_err(|e| format!("create dir {}: {}", dest.display(), e))?;
            }
            tar::EntryType::Regular | tar::EntryType::Continuous | tar::EntryType::GNUSparse => {
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("create parent {}: {}", parent.display(), e))?;
                }
                let mut out_f = File::create(&dest)
                    .map_err(|e| format!("create file {}: {}", dest.display(), e))?;
                std::io::copy(&mut entry, &mut out_f)
                    .map_err(|e| format!("write file {}: {}", dest.display(), e))?;
                if let Some(mt) = mtime_secs {
                    if mt > 0 {
                        let _ = out_f.set_modified(UNIX_EPOCH + Duration::from_secs(mt));
                    }
                }
            }
            tar::EntryType::Link => {
                if let Ok(Some(link)) = entry.link_name() {
                    deferred_hardlinks.push((pkg_name, dest, link.to_string_lossy().into_owned()));
                }
            }
            tar::EntryType::Symlink => {
                if let Ok(Some(link)) = entry.link_name() {
                    deferred_symlinks.push((pkg_name, dest, link.to_string_lossy().into_owned()));
                }
            }
            _ => {}
        }
    }

    for (pkg_name, dest, link_target) in deferred_hardlinks {
        let pkg_root = stage_root.join(&pkg_name);
        let target_path = Path::new(&link_target);
        if let Some((target_pkg, clean_target)) = sanitize_tar_pkg_relpath(target_path, &allowed) {
            if target_pkg == pkg_name {
                let abs_target = stage_root.join(clean_target);
                if abs_target.is_file() {
                    if let Some(parent) = dest.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    if fs::hard_link(&abs_target, &dest).is_err() {
                        fs::copy(&abs_target, &dest).map_err(|e| {
                            format!(
                                "materialize hardlink {} -> {}: {}",
                                dest.display(),
                                abs_target.display(),
                                e
                            )
                        })?;
                    }
                }
            }
        } else if let Some(abs_target) =
            resolve_contained_path(&pkg_root, dest.parent().unwrap_or(&pkg_root), &link_target)
        {
            if abs_target.is_file() {
                if let Some(parent) = dest.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if fs::hard_link(&abs_target, &dest).is_err() {
                    let _ = fs::copy(&abs_target, &dest);
                }
            }
        }
    }

    for (pkg_name, dest, link_target) in deferred_symlinks {
        let pkg_root = stage_root.join(&pkg_name);
        let Some(abs_target) =
            resolve_contained_path(&pkg_root, dest.parent().unwrap_or(&pkg_root), &link_target)
        else {
            continue;
        };
        if abs_target.is_file() {
            if let Some(parent) = dest.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::copy(&abs_target, &dest);
        } else if abs_target.is_dir() && !dest.starts_with(&abs_target) {
            let _ = copy_dir_recursive_safe(&abs_target, &dest);
        }
    }

    Ok(())
}

fn swap_staged_packages_into_host(
    stage_root: &Path,
    old_root: &Path,
    host_r_libs_dir: &Path,
    changed_pkgs: &[String],
) -> Result<(), String> {
    for pkg in changed_pkgs {
        let staged = stage_root.join(pkg);
        if !staged.join("DESCRIPTION").is_file() {
            return Err(format!(
                "staged package {} is missing DESCRIPTION after WSL sync",
                pkg
            ));
        }
    }
    let _ = fs::create_dir_all(old_root);
    let mut swapped: Vec<String> = Vec::new();
    for pkg in changed_pkgs {
        let staged = stage_root.join(pkg);
        let dest = host_r_libs_dir.join(pkg);
        let backup = old_root.join(pkg);
        let had_existing = dest.exists();
        if had_existing {
            if let Err(e) = rename_with_retry(&dest, &backup) {
                return Err(format!("backup existing package {}: {}", pkg, e));
            }
        }
        if let Err(e) = rename_with_retry(&staged, &dest) {
            if had_existing && backup.exists() {
                let _ = rename_with_retry(&backup, &dest);
            }
            return Err(format!("install synced package {}: {}", pkg, e));
        }
        swapped.push(pkg.clone());
    }
    let _ = swapped;
    Ok(())
}

fn extract_wsl_packages_to_host(
    distro: &str,
    mirror_dir: &str,
    host_r_libs_dir: &Path,
    changed_pkgs: &[String],
) -> Result<(), String> {
    if changed_pkgs.is_empty() {
        return Ok(());
    }
    fs::create_dir_all(host_r_libs_dir)
        .map_err(|e| format!("create host r_libs dir failed: {}", e))?;
    let tag = &Uuid::new_v4().simple().to_string()[..12];
    let stage_root = host_r_libs_dir.join(format!(".pg_sync_stage_{}", tag));
    let old_root = host_r_libs_dir.join(format!(".pg_sync_old_{}", tag));
    fs::create_dir_all(&stage_root)
        .map_err(|e| format!("create stage dir failed: {}", e))?;

    let run_res = (|| -> Result<(), String> {
        for chunk in changed_pkgs.chunks(120) {
            let quoted_pkgs: Vec<String> = chunk.iter().map(|p| posix_shlex_quote(p)).collect();
            let remote_cmd = format!(
                "set -eu; tar -C {q} -cf - -- {pkgs}",
                q = posix_shlex_quote(mirror_dir),
                pkgs = quoted_pkgs.join(" ")
            );
            let mut cmd = std::process::Command::new("wsl");
            cmd.args(["-d", distro, "-u", "root", "--exec", "/bin/bash", "-c", &remote_cmd])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000 | 0x0000_0200);
            }
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("failed to spawn wsl tar sender: {}", e))?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "wsl tar sender missing stdout".to_string())?;
            let extract_res = extract_tar_stream_to_stage(stdout, &stage_root, chunk);
            let out = child.wait_with_output().map_err(|e| e.to_string())?;
            extract_res?;
            if !out.status.success() {
                let err_msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(if err_msg.is_empty() {
                    format!("wsl tar sender exited with {:?}", out.status.code())
                } else {
                    err_msg
                });
            }
        }
        swap_staged_packages_into_host(&stage_root, &old_root, host_r_libs_dir, changed_pkgs)
    })();

    let _ = fs::remove_dir_all(&stage_root);
    let _ = fs::remove_dir_all(&old_root);
    run_res
}

async fn commit_mirror_fingerprint(mgr: &Arc<PodmanManager>, mirror_dir: &str, fp: &str) -> bool {
    match mgr
        .engine_client()
        .rlibs_commit(mirror_dir, fp, Duration::from_secs(15))
        .await
    {
        Ok(Some(true)) => true,
        Ok(Some(false)) => false,
        Ok(None) | Err(_) => {
            let q_dst = posix_shlex_quote(mirror_dir);
            let q_fp = posix_shlex_quote(fp);
            let commit_script = format!(
                "set -eu\nDST={q_dst}\nrm -f \"$DST/.sync_incomplete\"\nprintf \"%s\" {q_fp} > \"$DST/.primigenius_sync_fingerprint.tmp\"\nmv \"$DST/.primigenius_sync_fingerprint.tmp\" \"$DST/.primigenius_sync_fingerprint\"\n",
                q_dst = q_dst,
                q_fp = q_fp
            );
            let mgr_c = Arc::clone(mgr);
            matches!(
                tokio::task::spawn_blocking(move || mgr_c.run_wsl(&commit_script, Duration::from_secs(15)))
                    .await
                    .ok()
                    .flatten(),
                Some(r) if r.code == 0
            )
        }
    }
}

#[derive(Default)]
struct AccelState {
    last_synced: Option<(String, String, String)>,
    generation: u64,
    sync_in_progress: bool,
}

pub struct WslRLibsAccelerator {
    state: Arc<Mutex<AccelState>>,
    sync_lock: Arc<tokio::sync::Mutex<()>>,
    swept_identities: Arc<Mutex<HashSet<(String, String)>>>,
    scratch_space_cache: Arc<Mutex<HashMap<(String, String), (Instant, bool)>>>,
}

impl WslRLibsAccelerator {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Arc::new(Mutex::new(AccelState::default())),
            sync_lock: Arc::new(tokio::sync::Mutex::new(())),
            swept_identities: Arc::new(Mutex::new(HashSet::new())),
            scratch_space_cache: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub fn invalidate(&self) {
        let mut st = self.state.lock().unwrap();
        st.last_synced = None;
        st.generation += 1;
    }

    fn mirror_target(&self, mgr: &PodmanManager, host_r_libs_dir: &Path) -> (String, String) {
        let identity = safe_segment(&mgr.runtime.identity, "default", 48);
        let dir_name = host_r_libs_dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("r_libs");
        let safe_dir = safe_segment(dir_name, "r_libs", 64);
        let mirror_dir = format!("{}/r_libs_mirror/{}/{}", WSL_ACCEL_ROOT, identity, safe_dir);
        let distro = mgr.wsl_distro_name();
        (distro, mirror_dir)
    }

    pub async fn warm_async(
        &self,
        mgr: &Arc<PodmanManager>,
        host_r_libs_dir: &Path,
        log_fn: Arc<dyn Fn(&str) + Send + Sync>,
    ) -> bool {
        if env_flag("PRIMIGENIUS_DISABLE_WSL_RLIBS_CACHE") || !cfg!(windows) {
            return false;
        }
        if mgr.runtime.identity.is_empty() || !mgr.is_engine_ready().await || !is_windows_drive_path(host_r_libs_dir) {
            return false;
        }
        let (pkg_map, fp) = scan_host_r_libs(host_r_libs_dir);
        if pkg_map.is_empty() || fp.is_empty() {
            return false;
        }
        let (distro, mirror_dir) = self.mirror_target(mgr, host_r_libs_dir);
        let cache_key = (distro, mirror_dir.clone(), fp.clone());

        let start_gen = {
            let mut st = self.state.lock().unwrap();
            if st.last_synced.as_ref() == Some(&cache_key) || st.sync_in_progress {
                return false;
            }
            st.sync_in_progress = true;
            st.generation
        };

        let mgr_c = Arc::clone(mgr);
        let host_dir = host_r_libs_dir.to_path_buf();
        let state_c = Arc::clone(&self.state);
        let sync_lock_c = Arc::clone(&self.sync_lock);

        tokio::spawn(async move {
            let _guard = sync_lock_c.lock().await;
            let (status, synced_count, elapsed_s, detail) =
                sync_r_libs_tar_pipe(&mgr_c, &host_dir, &mirror_dir, &pkg_map, &fp).await;
            match status {
                "CACHE_HIT" | "CACHE_SYNCED" => {
                    let mut st = state_c.lock().unwrap();
                    if st.generation == start_gen {
                        st.last_synced = Some(cache_key);
                    }
                    st.sync_in_progress = false;
                    if status == "CACHE_SYNCED" {
                        log_fn(&format!(
                            "[R-DOCKER] WSL ext4 R library cache ready ({} packages, synced {} in {:.2}s)",
                            pkg_map.len(),
                            synced_count,
                            elapsed_s
                        ));
                    }
                }
                "LOW_SPACE" => {
                    state_c.lock().unwrap().sync_in_progress = false;
                    log_fn("[WARN] WSL ext4 free space below 2 GiB; using direct host R library mount");
                }
                _ => {
                    state_c.lock().unwrap().sync_in_progress = false;
                    log_fn(&format!(
                        "[WARN] WSL R library mirror skipped ({}); using host mount",
                        detail
                    ));
                }
            }
        });
        true
    }

    pub async fn resolve_read_mount(
        &self,
        mgr: &Arc<PodmanManager>,
        host_r_libs_dir: &Path,
        log_fn: Arc<dyn Fn(&str) + Send + Sync>,
    ) -> (String, bool) {
        let host_str = host_r_libs_dir.to_string_lossy().into_owned();
        if env_flag("PRIMIGENIUS_DISABLE_WSL_RLIBS_CACHE") || !cfg!(windows) {
            return (host_str, false);
        }
        if mgr.runtime.identity.is_empty() || !mgr.is_engine_ready().await || !is_windows_drive_path(host_r_libs_dir) {
            return (host_str, false);
        }
        let (pkg_map, fp) = scan_host_r_libs(host_r_libs_dir);
        if pkg_map.is_empty() || fp.is_empty() {
            return (host_str, false);
        }
        let (distro, mirror_dir) = self.mirror_target(mgr, host_r_libs_dir);
        let cache_key = (distro, mirror_dir.clone(), fp.clone());

        let (warming, probe_gen) = {
            let st = self.state.lock().unwrap();
            if st.last_synced.as_ref() == Some(&cache_key) {
                return (mirror_dir, true);
            }
            (st.sync_in_progress, st.generation)
        };

        if warming {
            log_fn("[R-DOCKER] WSL ext4 R library cache warming in background; using host mount for this run");
            return (host_str, false);
        }

        let hit = match mgr
            .engine_client()
            .rlibs_probe(&mirror_dir, &fp, Duration::from_secs(5))
            .await
        {
            Ok(Some(h)) => h,
            Ok(None) | Err(_) => {
                let mgr_c = Arc::clone(mgr);
                let m_c = mirror_dir.clone();
                let fp_c = fp.clone();
                tokio::task::spawn_blocking(move || probe_wsl_mirror_hit(&mgr_c, &m_c, &fp_c))
                    .await
                    .unwrap_or(false)
            }
        };
        if hit {
            let mut st = self.state.lock().unwrap();
            if st.generation == probe_gen {
                st.last_synced = Some(cache_key);
            }
            return (mirror_dir, true);
        }

        self.warm_async(mgr, host_r_libs_dir, Arc::clone(&log_fn)).await;
        log_fn("[R-DOCKER] WSL ext4 R library cache warming in background; using host mount for this run");
        (host_str, false)
    }

    pub async fn prepare_install_stage(
        &self,
        mgr: &Arc<PodmanManager>,
        host_r_libs_dir: &Path,
        log_fn: &(dyn Fn(&str) + Send + Sync),
    ) -> Option<WslInstallStage> {
        if env_flag("PRIMIGENIUS_DISABLE_WSL_RLIBS_CACHE")
            || env_flag("PRIMIGENIUS_DISABLE_WSL_INSTALL_STAGE")
            || !cfg!(windows)
        {
            return None;
        }
        if mgr.runtime.identity.is_empty()
            || !mgr.is_engine_ready().await
            || !is_windows_drive_path(host_r_libs_dir)
        {
            return None;
        }
        let _ = fs::create_dir_all(host_r_libs_dir);
        let _guard = self.sync_lock.lock().await;
        let (host_pkg_map, host_fp) = scan_host_r_libs(host_r_libs_dir);
        let effective_fp = if host_fp.is_empty() {
            "EMPTY_RLIBS".to_string()
        } else {
            host_fp
        };
        let (distro, mirror_dir) = self.mirror_target(mgr, host_r_libs_dir);
        if distro.is_empty() {
            return None;
        }
        let (status, synced_count, elapsed_s, detail) =
            sync_r_libs_tar_pipe(mgr, host_r_libs_dir, &mirror_dir, &host_pkg_map, &effective_fp)
                .await;
        match status {
            "CACHE_HIT" | "CACHE_SYNCED" => {
                if status == "CACHE_SYNCED" && synced_count > 0 {
                    log_fn(&format!(
                        "[R-ACCEL] Prepared WSL ext4 install stage ({} packages synced in {:.2}s)",
                        synced_count, elapsed_s
                    ));
                } else {
                    log_fn("[R-ACCEL] Using WSL ext4 fast install stage for R packages");
                }
            }
            "LOW_SPACE" => {
                log_fn("[WARN] WSL ext4 free space below 2 GiB; installing directly to host R library");
                return None;
            }
            _ => {
                log_fn(&format!(
                    "[WARN] WSL ext4 install stage unavailable ({}); installing directly to host R library",
                    detail
                ));
                return None;
            }
        }

        // Invalidate fingerprint before mutating mirror_dir so interrupted installs cannot masquerade as clean cache hits.
        self.invalidate();
        let q_dst = posix_shlex_quote(&mirror_dir);
        let mark_dirty = format!(
            "set -eu; DST={}; rm -f \"$DST/.primigenius_sync_fingerprint\"",
            q_dst
        );
        let mgr_c = Arc::clone(mgr);
        let dirty_ok = matches!(
            tokio::task::spawn_blocking(move || mgr_c.run_wsl(&mark_dirty, Duration::from_secs(15)))
                .await
                .ok()
                .flatten(),
            Some(r) if r.code == 0
        );
        if !dirty_ok {
            log_fn("[WARN] Failed to mark WSL ext4 mirror before install; falling back to host R library");
            return None;
        }

        let mut before_wsl_sigs = match scan_wsl_r_libs_sigs(mgr, &mirror_dir).await {
            Ok(s) => s,
            Err(e) => {
                log_fn(&format!(
                    "[WARN] Failed to snapshot WSL ext4 install stage ({}); falling back to host R library",
                    e
                ));
                return None;
            }
        };

        // Guard against stale mirror drift (e.g. mirror had extra/missing packages despite a prior fingerprint).
        let keys_match = before_wsl_sigs.len() == host_pkg_map.len()
            && host_pkg_map.keys().all(|k| before_wsl_sigs.contains_key(k));
        if !keys_match {
            log_fn(&format!(
                "[R-ACCEL] Reconciling WSL ext4 stage with host R library (host={}, wsl={})...",
                host_pkg_map.len(),
                before_wsl_sigs.len()
            ));
            let (re_status, _, _, re_detail) =
                sync_r_libs_tar_pipe(mgr, host_r_libs_dir, &mirror_dir, &host_pkg_map, &effective_fp)
                    .await;
            if re_status != "CACHE_HIT" && re_status != "CACHE_SYNCED" {
                log_fn(&format!(
                    "[WARN] WSL ext4 stage reconciliation failed ({}); falling back to host R library",
                    re_detail
                ));
                return None;
            }
            let mgr_c2 = Arc::clone(mgr);
            let mark_dirty2 = format!(
                "set -eu; DST={}; rm -f \"$DST/.primigenius_sync_fingerprint\"",
                q_dst
            );
            let dirty2_ok = matches!(
                tokio::task::spawn_blocking(move || mgr_c2.run_wsl(&mark_dirty2, Duration::from_secs(15)))
                    .await
                    .ok()
                    .flatten(),
                Some(r) if r.code == 0
            );
            if !dirty2_ok {
                return None;
            }
            before_wsl_sigs = match scan_wsl_r_libs_sigs(mgr, &mirror_dir).await {
                Ok(s) => s,
                Err(_) => return None,
            };
            if before_wsl_sigs.len() != host_pkg_map.len()
                || !host_pkg_map.keys().all(|k| before_wsl_sigs.contains_key(k))
            {
                log_fn(&format!(
                    "[WARN] WSL ext4 stage scan count mismatch after reconcile (host={}, wsl={}); falling back to host R library",
                    host_pkg_map.len(),
                    before_wsl_sigs.len()
                ));
                return None;
            }
        }

        Some(WslInstallStage {
            mirror_dir,
            distro,
            before_wsl_sigs,
        })
    }

    pub async fn commit_install_stage(
        &self,
        mgr: &Arc<PodmanManager>,
        host_r_libs_dir: &Path,
        stage: &WslInstallStage,
        log_fn: &(dyn Fn(&str) + Send + Sync),
    ) -> Result<(usize, usize), String> {
        let t_start = Instant::now();
        let _guard = self.sync_lock.lock().await;
        let after_wsl_sigs = scan_wsl_r_libs_sigs(mgr, &stage.mirror_dir).await?;
        let (host_before_map, _) = scan_host_r_libs(host_r_libs_dir);

        let mut changed_pkgs: Vec<String> = after_wsl_sigs
            .iter()
            .filter(|(name, sig)| {
                stage.before_wsl_sigs.get(*name) != Some(*sig)
                    || !host_before_map.contains_key(name.as_str())
            })
            .map(|(name, _)| name.clone())
            .collect();
        changed_pkgs.sort();

        let mut removed_pkgs: Vec<String> = stage
            .before_wsl_sigs
            .keys()
            .filter(|name| !after_wsl_sigs.contains_key(*name) && is_safe_pkg_name(name))
            .cloned()
            .collect();
        removed_pkgs.sort();

        if !changed_pkgs.is_empty() {
            let distro = stage.distro.clone();
            let mirror = stage.mirror_dir.clone();
            let host_dir = host_r_libs_dir.to_path_buf();
            let pkgs_c = changed_pkgs.clone();
            tokio::task::spawn_blocking(move || {
                extract_wsl_packages_to_host(&distro, &mirror, &host_dir, &pkgs_c)
            })
            .await
            .map_err(|e| e.to_string())??;
        }

        for pkg in &removed_pkgs {
            let p = host_r_libs_dir.join(pkg);
            if p.is_dir() {
                let _ = fs::remove_dir_all(&p);
            }
        }

        let (new_host_map, new_fp) = scan_host_r_libs(host_r_libs_dir);
        let synced_keys_match = new_host_map.len() == after_wsl_sigs.len()
            && after_wsl_sigs.keys().all(|k| new_host_map.contains_key(k));
        if !synced_keys_match {
            return Err(format!(
                "host r_libs package set mismatch after sync (host={}, wsl={})",
                new_host_map.len(),
                after_wsl_sigs.len()
            ));
        }

        if !new_fp.is_empty() {
            if commit_mirror_fingerprint(mgr, &stage.mirror_dir, &new_fp).await {
                let mut st = self.state.lock().unwrap();
                st.last_synced = Some((
                    stage.distro.clone(),
                    stage.mirror_dir.clone(),
                    new_fp,
                ));
            }
        } else {
            let _ = commit_mirror_fingerprint(mgr, &stage.mirror_dir, "EMPTY_RLIBS").await;
        }

        if !changed_pkgs.is_empty() || !removed_pkgs.is_empty() {
            log_fn(&format!(
                "[R-ACCEL] Synced {} installed/updated and {} removed R packages from WSL ext4 to host in {:.2}s",
                changed_pkgs.len(),
                removed_pkgs.len(),
                t_start.elapsed().as_secs_f64()
            ));
        }

        Ok((changed_pkgs.len(), removed_pkgs.len()))
    }

    pub async fn prepare_container_scratch(
        &self,
        mgr: &Arc<PodmanManager>,
        run_tag: &str,
        log_fn: &(dyn Fn(&str) + Send + Sync),
    ) -> Option<String> {
        if env_flag("PRIMIGENIUS_DISABLE_WSL_SCRATCH") || !cfg!(windows) {
            return None;
        }
        if mgr.runtime.identity.is_empty() || !mgr.is_engine_ready().await {
            return None;
        }
        let identity = safe_segment(&mgr.runtime.identity, "default", 48);
        let safe_tag = safe_segment(run_tag, "run", 48);
        let scratch_path = format!("{}/scratch/{}/{}", WSL_ACCEL_ROOT, identity, safe_tag);

        let distro = mgr.wsl_distro_name();
        let sweep_key = (distro.clone(), identity.clone());
        let should_sweep = {
            let mut swept = self.swept_identities.lock().unwrap();
            swept.insert(sweep_key)
        };

        let space_key = (distro, identity.clone());
        let skip_df = {
            let cache = self.scratch_space_cache.lock().unwrap();
            if let Some((ts, ok)) = cache.get(&space_key) {
                if ts.elapsed() < SCRATCH_SPACE_TTL {
                    if !*ok {
                        return None;
                    }
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };

        let sweep_mins = if should_sweep { STALE_SCRATCH_MINUTES } else { 0 };
        match mgr
            .engine_client()
            .scratch_prepare(
                &identity,
                &safe_tag,
                MIN_SCRATCH_FREE_KB,
                skip_df,
                sweep_mins,
                Duration::from_secs(15),
            )
            .await
        {
            Ok(Some(v)) => {
                let status = v.get("status").and_then(Value::as_str).unwrap_or("");
                if status == "LOW_SPACE" {
                    self.scratch_space_cache
                        .lock()
                        .unwrap()
                        .insert(space_key, (Instant::now(), false));
                    return None;
                }
                if status == "SCRATCH_READY" {
                    if !skip_df {
                        self.scratch_space_cache
                            .lock()
                            .unwrap()
                            .insert(space_key, (Instant::now(), true));
                    }
                    return Some(
                        v.get("path")
                            .and_then(Value::as_str)
                            .unwrap_or(&scratch_path)
                            .to_string(),
                    );
                }
                None
            }
            Ok(None) | Err(_) => {
                if should_sweep {
                    let mgr_s = Arc::clone(mgr);
                    let sroot = format!("{}/scratch/{}", WSL_ACCEL_ROOT, identity);
                    tokio::task::spawn_blocking(move || {
                        let q = posix_shlex_quote(&sroot);
                        let cmd = format!(
                            "if [ -d {q} ]; then find {q} -mindepth 1 -maxdepth 1 -type d -mmin +{m} -exec rm -rf {{}} +; fi",
                            q = q,
                            m = STALE_SCRATCH_MINUTES
                        );
                        let _ = mgr_s.run_wsl(&cmd, Duration::from_secs(20));
                    });
                }

                let q_dir = posix_shlex_quote(&scratch_path);
                let cmd = if skip_df {
                    format!(
                        "set -eu\nDIR={}\nmkdir -p \"$DIR\"\nchmod 1777 \"$DIR\"\necho SCRATCH_READY\n",
                        q_dir
                    )
                } else {
                    format!(
                        "set -eu\nBASE_CHECK={q_root}\n[ -d \"$BASE_CHECK\" ] || BASE_CHECK=\"/\"\nAVAIL_KB=$(LC_ALL=C df -Pk \"$BASE_CHECK\" | awk 'NR==2 {{print $4}}')\nif [ -n \"$AVAIL_KB\" ] && [ \"$AVAIL_KB\" -lt {min_kb} ] 2>/dev/null; then\n  echo LOW_SPACE\n  exit 0\nfi\nDIR={q_dir}\nmkdir -p \"$DIR\"\nchmod 1777 \"$DIR\"\necho SCRATCH_READY\n",
                        q_root = posix_shlex_quote(WSL_ACCEL_ROOT),
                        min_kb = MIN_SCRATCH_FREE_KB,
                        q_dir = q_dir
                    )
                };

                let mgr_c = Arc::clone(mgr);
                let res = tokio::task::spawn_blocking(move || mgr_c.run_wsl(&cmd, Duration::from_secs(15)))
                    .await
                    .ok()
                    .flatten();
                match res {
                    Some(o) if o.code == 0 => {
                        if o.stdout.contains("LOW_SPACE") {
                            self.scratch_space_cache
                                .lock()
                                .unwrap()
                                .insert(space_key, (Instant::now(), false));
                            return None;
                        }
                        if o.stdout.contains("SCRATCH_READY") {
                            if !skip_df {
                                self.scratch_space_cache
                                    .lock()
                                    .unwrap()
                                    .insert(space_key, (Instant::now(), true));
                            }
                            return Some(scratch_path);
                        }
                        None
                    }
                    Some(o) => {
                        log_fn(&format!("[WARN] Could not prepare WSL scratch dir: {}", o.stderr.trim()));
                        None
                    }
                    None => None,
                }
            }
        }
    }

    pub fn cleanup_container_scratch(&self, mgr: &Arc<PodmanManager>, scratch_path: Option<&str>) {
        let Some(sp) = scratch_path else {
            return;
        };
        if sp.is_empty() {
            return;
        }
        let identity = safe_segment(&mgr.runtime.identity, "default", 48);
        let expected_prefix = format!("{}/scratch/{}/", WSL_ACCEL_ROOT, identity);
        let Some(tail) = sp.strip_prefix(&expected_prefix) else {
            return;
        };
        if tail.is_empty() || tail.contains('/') || tail == "." || tail == ".." {
            return;
        }
        let mgr_c = Arc::clone(mgr);
        let tail_owned = tail.to_string();
        let sp_owned = sp.to_string();
        tokio::spawn(async move {
            let rpc_ok = matches!(
                mgr_c
                    .engine_client()
                    .scratch_cleanup(&identity, &tail_owned, Duration::from_secs(15))
                    .await,
                Ok(Some(ref v)) if v.get("ok").and_then(Value::as_bool) == Some(true)
            );
            if !rpc_ok {
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = mgr_c.run_wsl(
                        &format!("rm -rf {}", posix_shlex_quote(&sp_owned)),
                        Duration::from_secs(15),
                    );
                })
                .await;
            }
        });
    }
}

pub fn apply_scratch_env(env: &mut HashMap<String, String>) {
    for k in ["TMPDIR", "TEMP", "TMP", "PRIMIGENIUS_SCRATCH_DIR"] {
        env.entry(k.to_string())
            .or_insert_with(|| CONTAINER_SCRATCH_DIR.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_wsl_stat_sigs_output_parses_colon_format_and_filters_unsafe_names() {
        let sample = "\
1796188785:1744:/var/lib/primigenius/r_libs_mirror/id1/r_libs/ComplexHeatmap/DESCRIPTION
1796188785:683:/var/lib/primigenius/r_libs_mirror/id1/r_libs/RColorBrewer/DESCRIPTION
1796188785:100:/var/lib/primigenius/r_libs_mirror/id1/r_libs/00LOCK-bad/DESCRIPTION
1796188785:100:/var/lib/primigenius/r_libs_mirror/id1/r_libs/.hidden/DESCRIPTION
bad_line_without_colons
";
        let sigs = parse_wsl_stat_sigs_output(sample);
        assert_eq!(sigs.len(), 2);
        assert_eq!(sigs.get("ComplexHeatmap"), Some(&(1796188785, 1744)));
        assert_eq!(sigs.get("RColorBrewer"), Some(&(1796188785, 683)));
    }

    #[test]
    fn extract_tar_stream_and_atomic_swap_preserves_files_and_rejects_traversal() {
        let tmp = tempfile::TempDir::new().unwrap();
        let host_dir = tmp.path().join("r_libs");
        let stage_dir = tmp.path().join("stage");
        let old_dir = tmp.path().join("old");
        fs::create_dir_all(host_dir.join("pkgA")).unwrap();
        fs::write(host_dir.join("pkgA").join("DESCRIPTION"), "Package: pkgA\nVersion: 0.9\n").unwrap();
        fs::create_dir_all(&stage_dir).unwrap();

        let mut tar_bytes = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_bytes);

            // Regular DESCRIPTION file for pkgA
            let desc = b"Package: pkgA\nVersion: 1.0\n";
            let mut hdr = tar::Header::new_ustar();
            hdr.set_size(desc.len() as u64);
            hdr.set_mode(0o644);
            hdr.set_mtime(1_700_000_000);
            hdr.set_cksum();
            builder.append_data(&mut hdr, "pkgA/DESCRIPTION", &desc[..]).unwrap();

            // Relative symlink inside pkgA pointing to DESCRIPTION
            let mut shdr = tar::Header::new_ustar();
            shdr.set_entry_type(tar::EntryType::Symlink);
            shdr.set_size(0);
            shdr.set_mode(0o777);
            shdr.set_link_name("DESCRIPTION").unwrap();
            shdr.set_cksum();
            builder.append_data(&mut shdr, "pkgA/DESC_LINK", std::io::empty()).unwrap();

            // Unlisted package should be ignored
            let evil = b"should not extract";
            let mut ehdr = tar::Header::new_ustar();
            ehdr.set_size(evil.len() as u64);
            ehdr.set_mode(0o644);
            ehdr.set_cksum();
            builder.append_data(&mut ehdr, "otherPkg/DESCRIPTION", &evil[..]).unwrap();

            builder.finish().unwrap();
        }

        let changed = vec!["pkgA".to_string()];
        extract_tar_stream_to_stage(&tar_bytes[..], &stage_dir, &changed).unwrap();
        assert!(stage_dir.join("pkgA/DESCRIPTION").is_file());
        assert!(stage_dir.join("pkgA/DESC_LINK").is_file());
        assert!(!stage_dir.join("otherPkg").exists());

        swap_staged_packages_into_host(&stage_dir, &old_dir, &host_dir, &changed).unwrap();
        let installed_desc = fs::read_to_string(host_dir.join("pkgA/DESCRIPTION")).unwrap();
        assert!(installed_desc.contains("Version: 1.0"));
        let linked_desc = fs::read_to_string(host_dir.join("pkgA/DESC_LINK")).unwrap();
        assert_eq!(linked_desc, installed_desc);
    }
}
