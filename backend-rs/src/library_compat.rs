use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

static RE_R_BUILT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^Built:\s*R\s+(\d+\.\d+)(?:\.\d+)?\s*;\s*([^;\r\n]+)").unwrap());
static RE_R_VER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^Version:\s*(\d+\.\d+)").unwrap());

fn list_package_dirs(path: &Path) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(path) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("00LOCK") || name.starts_with('.') {
            continue;
        }
        if p.join("DESCRIPTION").is_file() {
            out.push(p);
        }
    }
    out
}

/// Reuse a proven-compatible existing R library in place, without copying it.
pub fn resolve_library(
    primary: &Path,
    legacy: &[PathBuf],
    state_file: &Path,
    r_version: &str,
    bioconductor_version: &str,
) -> PathBuf {
    let state: Value = fs::read_to_string(state_file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null);
    let obj = state.as_object();

    if !list_package_dirs(primary).is_empty() {
        return primary.to_path_buf();
    }

    let family: String = r_version
        .split('.')
        .take(2)
        .collect::<Vec<_>>()
        .join(".");

    if let Some(bioc) = obj
        .and_then(|m| m.get("bioconductor_version"))
        .and_then(Value::as_str)
    {
        if !bioc.is_empty() && bioc != bioconductor_version {
            return primary.to_path_buf();
        }
    }

    let recorded = obj
        .and_then(|m| m.get("r_version"))
        .and_then(Value::as_str)
        == Some(r_version)
        && obj
            .and_then(|m| m.get("bioconductor_version"))
            .and_then(Value::as_str)
            == Some(bioconductor_version);

    let mut candidates: Vec<PathBuf> = Vec::new();
    if recorded {
        if let Some(saved) = obj.and_then(|m| m.get("library_path")).and_then(Value::as_str) {
            let p = PathBuf::from(saved);
            if p.is_absolute() && !candidates.contains(&p) {
                candidates.push(p);
            }
        }
    }
    for leg in legacy {
        if !candidates.contains(leg) {
            candidates.push(leg.clone());
        }
    }

    let built_re = &*RE_R_BUILT;
    let ver_re = &*RE_R_VER;

    for candidate in candidates {
        let packages = list_package_dirs(&candidate);
        if packages.is_empty() {
            continue;
        }
        let mut compatible = true;
        for pkg_dir in &packages {
            let desc_path = pkg_dir.join("DESCRIPTION");
            let Ok(raw) = fs::read(&desc_path) else {
                compatible = false;
                break;
            };
            let slice = if raw.len() > 128 * 1024 {
                &raw[..128 * 1024]
            } else {
                &raw[..]
            };
            let description = String::from_utf8_lossy(slice);
            if let Some(cap) = built_re.captures(&description) {
                if &cap[1] != family || cap[2].trim() != "x86_64-pc-linux-gnu" {
                    compatible = false;
                    break;
                }
            } else if !recorded {
                compatible = false;
                break;
            }
            if pkg_dir
                .file_name()
                .and_then(|s| s.to_str())
                .map(|s| s.eq_ignore_ascii_case("biocversion"))
                .unwrap_or(false)
            {
                let Some(vcap) = ver_re.captures(&description) else {
                    compatible = false;
                    break;
                };
                if &vcap[1] != bioconductor_version {
                    compatible = false;
                    break;
                }
            }
        }
        if compatible {
            return candidate;
        }
    }

    primary.to_path_buf()
}
