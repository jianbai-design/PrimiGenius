use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock as TokioRwLock;

use crate::cli_binder::posix_shlex_quote;
use crate::npipe_docker::{demux_docker_stream, OwnedEngineClient};
use crate::podman_manager::{host_path_to_wsl, publish_runtime_state, PodmanManager};
use crate::routes_podman::{
    parse_image_ref, R_DOCKER_IMAGE, R_DOCKER_IMAGE_DIGEST, R_DOCKER_IMAGE_TAG,
    R_DOCKER_IMAGE_TAGGED, R_VERSION,
};
use crate::runtime_storage::available_free_space;

pub const R_DOCKER_IMAGE_CONFIG_DIGEST: &str =
    "sha256:766543abfc3d0b569060c1b3a0c6f674e7a9c1258fb638d64a00a506c5a20fd7";

pub const BIOCONDUCTOR_VERSION: &str = "3.23";
pub const R_CUSTOM_RECIPE_VERSION: u64 = 6;
pub const R_CUSTOM_IMAGE: &str = "primigenius-r-base:r4.6.1-bioc3.23-v6";
pub const R_LIBRARY_GENERATION: &str = "r4.6.1-bioc3.23";
pub const R_LEGACY_CUSTOM_IMAGES: &[&str] = &[
    "primigenius-r-base:install-v2",
    "primigenius-r-base:r4.6.1-bioc3.23-v3",
    "primigenius-r-base:r4.6.1-bioc3.23-v4",
    "primigenius-r-base:r4.6.1-bioc3.23-v5",
];

pub const R_IMAGE_ARCHIVE_NAME: &str = "rocker_r-ver-4.6.1.tar.gz";
pub const R_IMAGE_ARCHIVE_SHA256: &str =
    "a9b6b8b1190ed9c18138c5c9033788c47ad4e1ae46a1e1ea03bc761a84ee00d2";
pub const R_IMAGE_ARCHIVE_SIZE: u64 = 397_702_823;
pub const R_IMAGE_ARCHIVE_URL: &str =
    "https://github.com/jianbai-design/PrimiGenius-images/releases/download/r-4.6.1/rocker_r-ver-4.6.1.tar.gz";
pub const R_IMAGE_ARCHIVE_ACCELERATORS: &[&str] = &[
    "https://gh-proxy.com/",
    "https://gh-proxy.org/",
    "https://v4.gh-proxy.org/",
    "https://v6.gh-proxy.org/",
    "https://cdn.gh-proxy.org/",
    "https://hk.gh-proxy.org/",
    "https://edgeone.gh-proxy.org/",
    "https://tvv.tw/",
    "https://gh.chjina.com/",
    "https://git.yylx.win/",
    "https://ghfast.top/",
    "https://ghproxy.vip/",
    "https://eo.gh-proxy.cn/github/",
];

pub const R_RUST_SERIES: &str = "1.89";
pub const R_RUST_MIN_VERSION: &str = "1.88.0";

pub const R_SYSTEM_DEPS: &str = concat!(
    "ca-certificates build-essential gfortran make pkg-config cmake rustc-1.89 cargo-1.89 ",
    "libuv1-dev libgdal-dev libproj-dev libgeos-dev libudunits2-dev ",
    "libharfbuzz-dev libfribidi-dev libfontconfig1-dev libfreetype-dev ",
    "libpng-dev libtiff-dev libjpeg-dev libcairo2-dev libxt-dev ",
    "libtcl8.6 libtk8.6 tcl8.6-dev tk8.6-dev tcl-dev tk-dev ",
    "libcurl4-openssl-dev libxml2-dev libssl-dev libgit2-dev ",
    "zlib1g-dev libbz2-dev liblzma-dev libsqlite3-dev"
);

pub const R_RUST_CHECK: &str = concat!(
    "rustc --version && cargo --version && ",
    "dpkg --compare-versions \"$(rustc --version | cut -d ' ' -f2)\" ge 1.88.0 && ",
    "dpkg --compare-versions \"$(cargo --version | cut -d ' ' -f2)\" ge 1.88.0 ",
    "|| { echo \"[SYS-DEPS] Rust/Cargo >= 1.88.0 required; R installation stopped.\" >&2; exit 1; }; "
);

pub const R_TCLTK_CHECK: &str =
    "suppressWarnings(library(tcltk)); stopifnot(tclvalue(tcl(\"expr\", \"1+1\")) == \"2\"); ";

pub const R_RUST_SETUP: &str = concat!(
    "ln -sf /usr/bin/rustc-1.89 /usr/local/bin/rustc && ",
    "ln -sf /usr/bin/cargo-1.89 /usr/local/bin/cargo || exit 1; ",
    "rustc --version && cargo --version && ",
    "dpkg --compare-versions \"$(rustc --version | cut -d ' ' -f2)\" ge 1.88.0 && ",
    "dpkg --compare-versions \"$(cargo --version | cut -d ' ' -f2)\" ge 1.88.0 ",
    "|| { echo \"[SYS-DEPS] Rust/Cargo >= 1.88.0 required; R installation stopped.\" >&2; exit 1; }; "
);

pub const R_APT_HTTPS_SETUP: &str = concat!(
    "sed -i 's|http://archive.ubuntu.com|https://archive.ubuntu.com|g; ",
    "s|http://security.ubuntu.com|https://security.ubuntu.com|g' ",
    "/etc/apt/sources.list.d/ubuntu.sources 2>/dev/null || true;"
);

pub const R_APT_MIRRORS: &[(&str, &str)] = &[
    ("tuna", "https://mirrors.tuna.tsinghua.edu.cn/ubuntu"),
    ("ustc", "https://mirrors.ustc.edu.cn/ubuntu"),
    ("aliyun", "https://mirrors.aliyun.com/ubuntu"),
    ("official", "https://archive.ubuntu.com/ubuntu"),
];

pub const R_IMAGE_LIBRARY_PACKAGES: &[&str] = &[
    "base",
    "boot",
    "class",
    "cluster",
    "codetools",
    "compiler",
    "datasets",
    "foreign",
    "graphics",
    "grDevices",
    "grid",
    "KernSmooth",
    "lattice",
    "MASS",
    "Matrix",
    "methods",
    "mgcv",
    "nlme",
    "nnet",
    "parallel",
    "rpart",
    "spatial",
    "splines",
    "stats",
    "stats4",
    "survival",
    "tcltk",
    "tools",
    "utils",
];

pub fn is_r_image_package(pkg_name: &str) -> bool {
    let lower = pkg_name.trim().to_ascii_lowercase();
    if lower == "r" {
        return true;
    }
    R_IMAGE_LIBRARY_PACKAGES
        .iter()
        .any(|p| p.eq_ignore_ascii_case(&lower))
}

pub fn r_base_packages_r_literal() -> String {
    let mut all: Vec<&str> = Vec::with_capacity(R_IMAGE_LIBRARY_PACKAGES.len() + 1);
    all.push("R");
    all.extend_from_slice(R_IMAGE_LIBRARY_PACKAGES);
    all.sort();
    let quoted: Vec<String> = all.iter().map(|s| format!("\"{}\"", s)).collect();
    format!("c({})", quoted.join(","))
}

pub fn r_custom_recipe_sha256() -> String {
    let deps: Vec<&str> = R_SYSTEM_DEPS.split_whitespace().collect();
    let mirrors: Vec<[&str; 2]> = R_APT_MIRRORS.iter().map(|(k, v)| [*k, *v]).collect();
    let mut map: BTreeMap<&str, Value> = BTreeMap::new();
    map.insert("apt_https_setup", json!(R_APT_HTTPS_SETUP));
    map.insert("apt_mirrors", json!(mirrors));
    map.insert("apt_no_install_recommends", json!(true));
    map.insert("apt_retries", json!(3));
    map.insert("apt_timeout_seconds", json!(30));
    map.insert("base_image", json!(R_DOCKER_IMAGE));
    map.insert("locale", json!("en_US.UTF-8"));
    map.insert("recipe_version", json!(R_CUSTOM_RECIPE_VERSION));
    map.insert("rust_toolchain_setup", json!(R_RUST_SETUP));
    map.insert("system_dependencies", json!(deps));
    let serialized = serde_json::to_string(&map).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(serialized.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn r_libs_env_list() -> Vec<String> {
    vec![
        "R_LIBS=/r_libs:/usr/local/lib/R/site-library:/usr/lib/R/library".to_string(),
        "LANG=en_US.UTF-8".to_string(),
        "LC_ALL=en_US.UTF-8".to_string(),
    ]
}

pub fn r_system_deps_prefix() -> String {
    format!(
        "set -e; {}export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8; ",
        R_RUST_CHECK
    )
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("{}: {}", path.display(), e))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn read_manifest(path: &Path, recipe: &str) -> Result<Value, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("Cannot read manifest: {}", e))?;
    let data: Value =
        serde_json::from_str(&text).map_err(|e| format!("Invalid manifest JSON: {}", e))?;
    if data.get("schema").and_then(Value::as_i64) != Some(1)
        || data.get("recipe_sha256").and_then(Value::as_str) != Some(recipe)
    {
        return Err("Bundled R environment version does not match this application".to_string());
    }
    for field in ["image_id", "archive_sha256"] {
        let raw = data.get(field).and_then(Value::as_str).unwrap_or("");
        let hex_part = raw.strip_prefix("sha256:").unwrap_or(raw);
        if hex_part.len() != 64 || !hex_part.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')) {
            return Err(format!("Invalid R environment manifest: {}", field));
        }
    }
    let archive = data.get("archive").and_then(Value::as_str).unwrap_or("");
    if archive != "environment.tar.gz" && archive != "environment.tar.xz" {
        return Err("Invalid R environment archive name".to_string());
    }
    for field in ["archive_bytes", "image_bytes", "required_free_bytes"] {
        let val = data.get(field).and_then(Value::as_i64).unwrap_or(0);
        if val <= 0 {
            return Err(format!("Invalid R environment size: {}", field));
        }
    }
    Ok(data)
}

pub fn custom_r_image_matches_contract(inspect: &Value, recipe_sha256: &str) -> bool {
    let Some(labels) = inspect
        .get("Config")
        .and_then(|c| c.get("Labels"))
        .and_then(Value::as_object)
    else {
        return false;
    };
    labels.get("org.primigenius.r-version").and_then(Value::as_str) == Some(R_VERSION)
        && labels
            .get("org.primigenius.bioconductor-version")
            .and_then(Value::as_str)
            == Some(BIOCONDUCTOR_VERSION)
        && labels
            .get("org.primigenius.base-digest")
            .and_then(Value::as_str)
            == Some(R_DOCKER_IMAGE_DIGEST)
        && labels
            .get("org.primigenius.recipe-version")
            .and_then(Value::as_str)
            == Some(&R_CUSTOM_RECIPE_VERSION.to_string())
        && labels
            .get("org.primigenius.recipe-sha256")
            .and_then(Value::as_str)
            == Some(recipe_sha256)
}

pub fn is_custom_r_runtime_local_ref(image_ref: &str) -> bool {
    let raw = image_ref.trim();
    if raw.is_empty() {
        return false;
    }
    let (name, _tag, _dig) = parse_image_ref(raw);
    name.trim_matches('/')
        .rsplit('/')
        .next()
        .map(|seg| seg.eq_ignore_ascii_case("primigenius-r-base"))
        .unwrap_or(false)
}

pub fn is_pinned_r_runtime_local_ref(image_ref: &str) -> bool {
    let raw = image_ref.trim();
    if raw.is_empty() {
        return false;
    }
    let (name, tag, digest) = parse_image_ref(raw);
    let parts: Vec<String> = name
        .to_ascii_lowercase()
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();
    if parts.len() < 2 || parts[parts.len() - 2..] != ["rocker", "r-ver"] {
        return false;
    }
    if let Some(d) = digest {
        return d.eq_ignore_ascii_case(R_DOCKER_IMAGE_DIGEST);
    }
    tag.unwrap_or_default()
        .eq_ignore_ascii_case(R_DOCKER_IMAGE_TAG)
}

pub async fn remove_custom_r_runtime_images(
    client: &OwnedEngineClient,
    log_fn: &(dyn Fn(&str) + Send + Sync),
) -> HashSet<String> {
    let mut removed = HashSet::new();
    let Ok(images) = client.list_images(true, Duration::from_secs(15)).await else {
        return removed;
    };
    for img in images {
        let Some(id) = img.get("Id").and_then(Value::as_str) else {
            continue;
        };
        let tags: Vec<String> = img
            .get("RepoTags")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .filter(|s| *s != "<none>:<none>")
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let labels = img.get("Labels").and_then(Value::as_object);
        let is_r_layer = labels
            .map(|l| {
                l.get("org.primigenius.r-version").and_then(Value::as_str) == Some(R_VERSION)
                    && l.get("org.primigenius.base-digest").and_then(Value::as_str)
                        == Some(R_DOCKER_IMAGE_DIGEST)
            })
            .unwrap_or(false);
        if !tags.iter().any(|t| is_custom_r_runtime_local_ref(t)) && !is_r_layer {
            continue;
        }
        if removed.contains(id) {
            continue;
        }
        if client.remove_image(id, true).await.is_ok() {
            removed.insert(id.to_string());
            log_fn(&format!("[SYSTEM] Cascade-removed custom R image: {}", id));
        }
    }
    removed
}

pub async fn install_pinned_r_image_archive(
    mgr: &Arc<PodmanManager>,
    network_mode: &str,
    log_fn: Arc<dyn Fn(&str) + Send + Sync>,
) -> Result<(), String> {
    let archive_dir = mgr.podman_data_dir().join("downloads");
    let _ = fs::create_dir_all(&archive_dir);
    let archive_path = archive_dir.join(R_IMAGE_ARCHIVE_NAME);

    let mut need_download = true;
    if archive_path.is_file() {
        if let Ok(meta) = fs::metadata(&archive_path) {
            if meta.len() == R_IMAGE_ARCHIVE_SIZE
                && sha256_file(&archive_path).ok().as_deref() == Some(R_IMAGE_ARCHIVE_SHA256)
            {
                log_fn("[SYSTEM] Reusing verified R image archive from an earlier attempt");
                need_download = false;
            }
        }
        if need_download {
            let _ = fs::remove_file(&archive_path);
        }
    }

    if need_download {
        let mut urls: Vec<String> = R_IMAGE_ARCHIVE_ACCELERATORS
            .iter()
            .map(|p| format!("{}{}", p, R_IMAGE_ARCHIVE_URL))
            .collect();
        if network_mode == "cn" {
            urls.push(R_IMAGE_ARCHIVE_URL.to_string());
        } else {
            urls.insert(0, R_IMAGE_ARCHIVE_URL.to_string());
        }

        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .pool_idle_timeout(Duration::from_secs(60))
            .user_agent(format!("PrimiGenius/{}", R_VERSION))
            .build()
            .map_err(|e| e.to_string())?;
        let urls = crate::mirror_accel::probe_download_candidates(&http, &urls, false).await;
        let part_path = archive_dir.join(format!("{}.part", R_IMAGE_ARCHIVE_NAME));
        let mut errors = Vec::new();
        let mut downloaded = false;

        log_fn("[ARCHIVE_STATUS] Probing");
        for (idx, url) in urls.iter().enumerate() {
            let _ = fs::remove_file(&part_path);
            log_fn(&format!(
                "[DEBUG] R archive source {}/{}: {}",
                idx + 1,
                urls.len(),
                url
            ));
            let started = Instant::now();
            let res = http
                .get(url)
                .header("Accept", "application/octet-stream,*/*")
                .send()
                .await;
            match res {
                Ok(resp) if resp.status().is_success() => {
                    let total = resp.content_length().unwrap_or(0);
                    let mut stream = resp.bytes_stream();
                    let mut out = match File::create(&part_path) {
                        Ok(f) => f,
                        Err(e) => {
                            errors.push(format!("{}: {}", url, e));
                            continue;
                        }
                    };
                    let mut hasher = Sha256::new();
                    let mut received: u64 = 0;
                    let mut last_pct: i64 = -1;
                    let mut write_err = None;
                    loop {
                        let chunk_res =
                            tokio::time::timeout(Duration::from_secs(25), stream.next()).await;
                        let Some(chunk) = (match chunk_res {
                            Ok(opt) => opt,
                            Err(_) => {
                                write_err = Some("Download stream stalled (timeout)".to_string());
                                break;
                            }
                        }) else {
                            break;
                        };
                        match chunk {
                            Ok(bytes) => {
                                if let Err(e) = out.write_all(&bytes) {
                                    write_err = Some(e.to_string());
                                    break;
                                }
                                hasher.update(&bytes);
                                received += bytes.len() as u64;
                                let denom = if total > 0 { total } else { R_IMAGE_ARCHIVE_SIZE };
                                let pct = ((received * 100 / denom).min(99)) as i64;
                                if pct != last_pct {
                                    log_fn(&format!("[ARCHIVE_PROGRESS] {} {} {}", pct, received, denom));
                                    last_pct = pct;
                                }
                            }
                            Err(e) => {
                                write_err = Some(e.to_string());
                                break;
                            }
                        }
                    }
                    let _ = out.flush();
                    if let Some(we) = write_err {
                        crate::mirror_accel::record_mirror_result(url, false, 0.0);
                        errors.push(format!("{}: {}", url, we));
                        continue;
                    }
                    if received != R_IMAGE_ARCHIVE_SIZE {
                        crate::mirror_accel::record_mirror_result(url, false, 0.0);
                        errors.push(format!(
                            "{}: archive size mismatch: expected {}, got {}",
                            url, R_IMAGE_ARCHIVE_SIZE, received
                        ));
                        continue;
                    }
                    let sha = hex::encode(hasher.finalize());
                    if sha != R_IMAGE_ARCHIVE_SHA256 {
                        crate::mirror_accel::record_mirror_result(url, false, 0.0);
                        errors.push(format!(
                            "{}: archive SHA-256 mismatch: expected {}, got {}",
                            url, R_IMAGE_ARCHIVE_SHA256, sha
                        ));
                        continue;
                    }
                    if fs::rename(&part_path, &archive_path).is_err() {
                        let _ = fs::remove_file(&archive_path);
                        fs::rename(&part_path, &archive_path).map_err(|e| e.to_string())?;
                    }
                    crate::mirror_accel::record_mirror_result(
                        url,
                        true,
                        started.elapsed().as_secs_f64() * 1000.0,
                    );
                    downloaded = true;
                    break;
                }
                Ok(resp) => {
                    crate::mirror_accel::record_mirror_result(url, false, 0.0);
                    errors.push(format!("{}: HTTP {}", url, resp.status()));
                }
                Err(e) => {
                    crate::mirror_accel::record_mirror_result(url, false, 0.0);
                    errors.push(format!("{}: {}", url, e));
                }
            }
        }
        let _ = fs::remove_file(&part_path);
        if !downloaded {
            return Err(errors.join("; "));
        }
    }

    let wsl_path = host_path_to_wsl(&archive_path)?;
    log_fn("[ARCHIVE_STATUS] Loading");
    let mgr_c = Arc::clone(mgr);
    let load_cmd = format!("podman load -i {}", posix_shlex_quote(&wsl_path));
    let res = tokio::task::spawn_blocking(move || mgr_c.run_wsl(&load_cmd, Duration::from_secs(24 * 3600)))
        .await
        .map_err(|e| e.to_string())?;
    match res {
        Some(o) if o.code == 0 => {}
        Some(o) => {
            let detail = if !o.stderr.trim().is_empty() {
                o.stderr.trim().to_string()
            } else {
                o.stdout.trim().to_string()
            };
            return Err(if detail.is_empty() {
                "Image archive import failed".to_string()
            } else {
                detail
            });
        }
        None => return Err("Image archive import timed out or failed".to_string()),
    }

    log_fn("[ARCHIVE_STATUS] Verifying");
    let client = mgr.engine_client();
    let image = client
        .inspect_image(R_DOCKER_IMAGE_TAGGED, Duration::from_secs(15))
        .await?
        .ok_or_else(|| format!("Imported image {} not found", R_DOCKER_IMAGE_TAGGED))?;
    let actual_id = image
        .get("Id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if actual_id != R_DOCKER_IMAGE_CONFIG_DIGEST {
        let mgr_r = Arc::clone(mgr);
        let rm_cmd = format!(
            "podman rmi --no-prune {}",
            posix_shlex_quote(R_DOCKER_IMAGE_TAGGED)
        );
        let _ = tokio::task::spawn_blocking(move || mgr_r.run_wsl(&rm_cmd, Duration::from_secs(60))).await;
        return Err(format!(
            "imported image ID mismatch: expected {}, got {}",
            R_DOCKER_IMAGE_CONFIG_DIGEST,
            if actual_id.is_empty() { "unknown" } else { &actual_id }
        ));
    }
    let _ = fs::remove_file(&archive_path);
    Ok(())
}

/// Cross-process OS file lock handle for `preparation.lock` or `.primigenius_r_package.lock`.
pub struct OsFileLockGuard {
    file: File,
}

#[cfg(windows)]
fn lock_file_range(file: &File, exclusive: bool, wait_secs: u64) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, HANDLE};
    use windows_sys::Win32::Storage::FileSystem::{LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY};
    use windows_sys::Win32::System::IO::OVERLAPPED;

    let handle = file.as_raw_handle() as HANDLE;
    let flags = if exclusive {
        LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY
    } else {
        LOCKFILE_FAIL_IMMEDIATELY
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(wait_secs);
    loop {
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        let ok = unsafe { LockFileEx(handle, flags, 0, u32::MAX, u32::MAX, &mut overlapped) };
        if ok != 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32)
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(100));
            continue;
        }
        return Err(format!("LockFileEx failed: {}", err));
    }
}

#[cfg(windows)]
fn unlock_file_range(file: &File) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
    use windows_sys::Win32::System::IO::OVERLAPPED;
    let handle = file.as_raw_handle() as HANDLE;
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    unsafe {
        let _ = UnlockFileEx(handle, 0, u32::MAX, u32::MAX, &mut overlapped);
    }
}

#[cfg(not(windows))]
fn lock_file_range(_file: &File, _exclusive: bool, _wait_secs: u64) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
fn unlock_file_range(_file: &File) {}

impl OsFileLockGuard {
    pub fn acquire(path: &Path, exclusive: bool, wait_secs: u64) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let mut file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(path)
            .map_err(|e| format!("Cannot open lock file {}: {}", path.display(), e))?;
        if file.metadata().map(|m| m.len() == 0).unwrap_or(false) {
            let _ = file.write_all(b"0");
            let _ = file.flush();
        }
        lock_file_range(&file, exclusive, wait_secs)?;
        Ok(Self { file })
    }
}

impl Drop for OsFileLockGuard {
    fn drop(&mut self) {
        unlock_file_range(&self.file);
    }
}

/// Async in-process + cross-process RW lock for `/r_libs`.
pub struct RPackageRwLock {
    lock_file: PathBuf,
    rw: TokioRwLock<()>,
}

impl RPackageRwLock {
    pub fn new(lock_file: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            lock_file,
            rw: TokioRwLock::new(()),
        })
    }

    pub async fn read(&self) -> Result<(tokio::sync::RwLockReadGuard<'_, ()>, OsFileLockGuard), String> {
        let guard = self.rw.read().await;
        let path = self.lock_file.clone();
        let os_guard = tokio::task::spawn_blocking(move || OsFileLockGuard::acquire(&path, false, 1800))
            .await
            .map_err(|e| e.to_string())??;
        Ok((guard, os_guard))
    }

    pub async fn write(&self) -> Result<(tokio::sync::RwLockWriteGuard<'_, ()>, OsFileLockGuard), String> {
        let guard = self.rw.write().await;
        let path = self.lock_file.clone();
        let os_guard = tokio::task::spawn_blocking(move || OsFileLockGuard::acquire(&path, true, 1800))
            .await
            .map_err(|e| e.to_string())??;
        Ok((guard, os_guard))
    }
}

/// Spawn a streaming XZ decompressor that exposes `std::io::Read` for `load_image_stream`.
struct XzPipeReader {
    rx: std::sync::mpsc::Receiver<Result<Vec<u8>, String>>,
    cur: Vec<u8>,
    pos: usize,
    done: bool,
}

impl XzPipeReader {
    fn open(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| format!("{}: {}", path.display(), e))?;
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<Vec<u8>, String>>(4);
        std::thread::Builder::new()
            .name("xz-decompress".into())
            .spawn(move || {
                struct ChanWriter(std::sync::mpsc::SyncSender<Result<Vec<u8>, String>>);
                impl Write for ChanWriter {
                    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                        if buf.is_empty() {
                            return Ok(0);
                        }
                        self.0
                            .send(Ok(buf.to_vec()))
                            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "receiver closed"))?;
                        Ok(buf.len())
                    }
                    fn flush(&mut self) -> io::Result<()> {
                        Ok(())
                    }
                }
                let mut reader = BufReader::with_capacity(256 * 1024, file);
                let mut writer = BufWriter::with_capacity(512 * 1024, ChanWriter(tx.clone()));
                if let Err(e) = lzma_rs::xz_decompress(&mut reader, &mut writer) {
                    let _ = tx.send(Err(format!("XZ decompression failed: {}", e)));
                }
                let _ = writer.flush();
            })
            .map_err(|e| e.to_string())?;
        Ok(Self {
            rx,
            cur: Vec::new(),
            pos: 0,
            done: false,
        })
    }
}

impl Read for XzPipeReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.done || out.is_empty() {
            return Ok(0);
        }
        while self.pos >= self.cur.len() {
            match self.rx.recv() {
                Ok(Ok(chunk)) => {
                    self.cur = chunk;
                    self.pos = 0;
                }
                Ok(Err(e)) => {
                    self.done = true;
                    return Err(io::Error::new(io::ErrorKind::InvalidData, e));
                }
                Err(_) => {
                    self.done = true;
                    return Ok(0);
                }
            }
        }
        let avail = &self.cur[self.pos..];
        let n = avail.len().min(out.len());
        out[..n].copy_from_slice(&avail[..n]);
        self.pos += n;
        Ok(n)
    }
}

#[derive(Clone, Debug)]
struct OfflineStatus {
    state: String,
    ready: bool,
    phase: String,
    error: Option<String>,
    image_id: Option<String>,
    previous_image_id: Option<String>,
}

pub struct OfflineR {
    pub bundle_dir: PathBuf,
    pub state_dir: PathBuf,
    pub recipe_sha256: String,
    pub legacy_ref: String,
    pub consume_archive: bool,
    r_libs_dir: PathBuf,
    r_package_lock: Arc<RPackageRwLock>,
    podman_manager: Arc<PodmanManager>,
    log_fn: Arc<dyn Fn(&str) + Send + Sync>,
    on_r_state_change: Arc<dyn Fn(&Value) + Send + Sync>,
    status: Mutex<OfflineStatus>,
    ensure_lock: tokio::sync::Mutex<()>,
    worker_lock: Mutex<bool>,
}

impl OfflineR {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        bundle_dir: PathBuf,
        state_dir: PathBuf,
        r_libs_dir: PathBuf,
        r_package_lock: Arc<RPackageRwLock>,
        podman_manager: Arc<PodmanManager>,
        consume_archive: bool,
        log_fn: Arc<dyn Fn(&str) + Send + Sync>,
        on_r_state_change: Arc<dyn Fn(&Value) + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            bundle_dir,
            state_dir,
            recipe_sha256: r_custom_recipe_sha256(),
            legacy_ref: R_CUSTOM_IMAGE.to_string(),
            consume_archive,
            r_libs_dir,
            r_package_lock,
            podman_manager,
            log_fn,
            on_r_state_change,
            status: Mutex::new(OfflineStatus {
                state: "pending".to_string(),
                ready: false,
                phase: "waiting".to_string(),
                error: None,
                image_id: None,
                previous_image_id: None,
            }),
            ensure_lock: tokio::sync::Mutex::new(()),
            worker_lock: Mutex::new(false),
        })
    }

    pub fn snapshot(&self) -> Value {
        let s = self.status.lock().unwrap();
        json!({
            "state": s.state,
            "ready": s.ready,
            "phase": s.phase,
            "error": s.error,
            "image_id": s.image_id,
            "previous_image_id": s.previous_image_id,
            "recipe_sha256": self.recipe_sha256,
            "transport": "local",
            "deployment": "bundled-offline",
        })
    }

    pub fn current_image_id(&self) -> Option<String> {
        self.status.lock().unwrap().image_id.clone()
    }

    pub fn set_state(&self, state: &str, phase: &str, error: Option<&str>) {
        {
            let mut s = self.status.lock().unwrap();
            s.state = state.to_string();
            s.ready = state == "ready";
            s.phase = phase.to_string();
            s.error = error.map(ToString::to_string);
        }
        let msg = if let Some(err) = error {
            format!("[R-ENV] {}: {}", phase, err)
        } else {
            format!("[R-ENV] {}", phase)
        };
        (self.log_fn)(&msg);
        let snap = self.snapshot();
        (self.on_r_state_change)(&snap);
        publish_runtime_state("r", &snap);
    }

    pub fn start(self: &Arc<Self>) {
        if self.current_image_id().is_some() {
            return;
        }
        {
            let mut running = self.worker_lock.lock().unwrap();
            if *running {
                return;
            }
            *running = true;
        }
        let me = Arc::clone(self);
        tokio::spawn(async move {
            let _ = me.ensure().await;
            *me.worker_lock.lock().unwrap() = false;
        });
    }

    async fn check_space(&self, manifest: &Value) -> Result<(), String> {
        let required = manifest
            .get("required_free_bytes")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let mut probe = self.podman_manager.podman_data_dir();
        while !probe.exists() {
            if let Some(p) = probe.parent() {
                probe = p.to_path_buf();
            } else {
                break;
            }
        }
        let free = available_free_space(&probe);
        if free < required {
            return Err(format!(
                "R environment needs at least {} MiB free on the runtime disk",
                required / (1024 * 1024)
            ));
        }
        if let Ok(Some(v)) = self
            .podman_manager
            .engine_client()
            .fs_statfs("/var/lib/containers/storage", true, Duration::from_secs(10))
            .await
        {
            if let Some(avail_bytes) = v.get("avail_bytes").and_then(Value::as_u64) {
                if avail_bytes < required {
                    return Err("Insufficient free space inside the runtime filesystem".to_string());
                }
                return Ok(());
            }
        }
        let mgr_c = Arc::clone(&self.podman_manager);
        let res = tokio::task::spawn_blocking(move || {
            mgr_c.run_wsl("df -Pk /var/lib/containers/storage | tail -1", Duration::from_secs(10))
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| "Cannot verify free space in the runtime filesystem".to_string())?;
        if res.code != 0 {
            return Err("Cannot verify free space in the runtime filesystem".to_string());
        }
        let last_line = res.stdout.lines().last().unwrap_or("");
        let avail_kb: u64 = last_line
            .split_whitespace()
            .nth(3)
            .and_then(|s| s.parse::<u64>().ok())
            .ok_or_else(|| "Invalid runtime free-space response".to_string())?;
        if avail_kb * 1024 < required {
            return Err("Insufficient free space inside the runtime filesystem".to_string());
        }
        Ok(())
    }

    async fn validate_environment(&self, client: &OwnedEngineClient, image_id: &str) -> Result<(), String> {
        let _rw_guard = self.r_package_lock.read().await?;
        let r_script = format!(
            ".libPaths(c(\"/r_libs\", .libPaths())); stopifnot(as.character(getRversion()) == \"{}\"); {}p <- installed.packages(lib.loc=\"/r_libs\"); bad <- p[,\"Package\"][!vapply(p[,\"Package\"], requireNamespace, logical(1), quietly=TRUE)]; if(length(bad)) stop(paste(\"Existing packages cannot load:\", paste(bad,collapse=\", \"))); cat(\"R_ENV_VALIDATED\\n\")",
            R_VERSION, R_TCLTK_CHECK
        );
        let deps = format!(
            "set -e; for dep in locales {}; do dpkg-query -W -f='${{Status}}' \"$dep\" | grep -qx \"install ok installed\"; done; ",
            R_SYSTEM_DEPS
        );
        let command = format!(
            "{}{}Rscript -e {}",
            deps,
            R_RUST_CHECK,
            posix_shlex_quote(&r_script)
        );
        let r_libs_src = self.r_libs_dir.to_string_lossy().into_owned();
        let payload = json!({
            "Image": image_id,
            "Cmd": ["bash", "-ec", command],
            "Env": r_libs_env_list(),
            "User": "0",
            "HostConfig": {
                "NetworkMode": "none",
                "LogConfig": { "Type": "json-file" },
                "Mounts": [{
                    "Target": "/r_libs",
                    "Source": r_libs_src,
                    "Type": "bind",
                    "ReadOnly": true
                }]
            }
        });
        let cid = client
            .create_container(None, payload, Duration::from_secs(30))
            .await?;
        let outcome: Result<(), String> = async {
            client.start_container(&cid).await?;
            let status_code = client
                .wait_container(&cid, Some(Duration::from_secs(600)))
                .await?;
            let raw_logs = client
                .container_logs_once(&cid, None, None, false)
                .await
                .unwrap_or_default();
            let mut text = String::new();
            for (_st, chunk) in demux_docker_stream(&raw_logs) {
                text.push_str(&String::from_utf8_lossy(&chunk));
            }
            for line in text.lines() {
                (self.log_fn)(&format!("[R-ENV-VERIFY] {}", line));
            }
            if status_code != 0 || !text.contains("R_ENV_VALIDATED") {
                let tail: String = text
                    .chars()
                    .rev()
                    .take(8000)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                return Err(format!("R environment compatibility validation failed: {}", tail));
            }
            Ok(())
        }
        .await;
        let _ = client.remove_container(&cid, true).await;
        outcome
    }

    pub async fn ensure(&self) -> Result<String, String> {
        if let Some(id) = self.current_image_id() {
            return Ok(id);
        }
        let _guard = self.ensure_lock.lock().await;
        if let Some(id) = self.current_image_id() {
            return Ok(id);
        }

        self.set_state("preparing", "checking", None);

        let lock_path = self.state_dir.join("prepare.lock");
        let os_lock = tokio::task::spawn_blocking(move || {
            OsFileLockGuard::acquire(&lock_path, true, 1800)
        })
        .await
        .map_err(|e| e.to_string())?;
        let _os_lock = match os_lock {
            Ok(g) => g,
            Err(e) => {
                self.set_state("attention", "failed", Some(&e));
                return Err(e);
            }
        };

        let res: Result<String, String> = async {
            if self.podman_manager.wsl_storage_missing.load(Ordering::SeqCst) {
                return Err(self.podman_manager.runtime_last_error());
            }
            if !self.podman_manager.is_engine_ready().await {
                return Err("Local engine is not ready; retry after it starts".to_string());
            }
            let client = self.podman_manager.engine_client();

            let manifest_path = self.bundle_dir.join("manifest.json");
            let mut manifest = if manifest_path.is_file() {
                Some(read_manifest(&manifest_path, &self.recipe_sha256)?)
            } else {
                None
            };

            let state_file = self.state_dir.join("active.json");
            let old_state: Value = fs::read_to_string(&state_file)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| json!({}));

            let mut refs: Vec<String> = Vec::new();
            if let Some(m_id) = manifest
                .as_ref()
                .and_then(|m| m.get("image_id"))
                .and_then(Value::as_str)
            {
                refs.push(m_id.to_string());
            }
            if let Some(old_id) = old_state.get("image_id").and_then(Value::as_str) {
                if !refs.iter().any(|r| r == old_id) {
                    refs.push(old_id.to_string());
                }
            }
            if !refs.iter().any(|r| r == &self.legacy_ref) {
                refs.push(self.legacy_ref.clone());
            }

            let mut retained_id: Option<String> = old_state
                .get("image_id")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let mut image_inspect: Option<Value> = None;

            for r in refs {
                let Ok(Some(cand)) = client.inspect_image(&r, Duration::from_secs(15)).await else {
                    continue;
                };
                if custom_r_image_matches_contract(&cand, &self.recipe_sha256) {
                    let cand_id = cand
                        .get("Id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if r == self.legacy_ref && retained_id.is_none() && !cand_id.is_empty() {
                        retained_id = Some(cand_id.clone());
                    }
                    let already_validated = old_state.get("validation_schema").and_then(Value::as_i64)
                        == Some(1)
                        && old_state.get("recipe_sha256").and_then(Value::as_str)
                            == Some(&self.recipe_sha256)
                        && old_state.get("image_id").and_then(Value::as_str)
                            == Some(cand_id.as_str());
                    if !already_validated {
                        self.set_state("preparing", "validating-existing", None);
                        if let Err(e) = self.validate_environment(&client, &cand_id).await {
                            (self.log_fn)(&format!(
                                "[R-ENV] Existing environment retained but not activated: {}",
                                e
                            ));
                            if manifest
                                .as_ref()
                                .and_then(|m| m.get("image_id"))
                                .and_then(Value::as_str)
                                == Some(cand_id.as_str())
                            {
                                return Err(e);
                            }
                            continue;
                        }
                    }
                    image_inspect = Some(cand);
                    break;
                }
            }

            if image_inspect.is_none() {
                let Some(m) = manifest.as_ref() else {
                    return Err("Offline R resources are missing. Run the installer containing the matching R environment to repair this installation.".to_string());
                };
                let mut archive_path = self
                    .bundle_dir
                    .join("stage")
                    .join(m.get("archive").and_then(Value::as_str).unwrap_or(""));
                let recovery_manifest = self.state_dir.join("recovery").join("manifest.json");
                if !archive_path.is_file() && recovery_manifest.is_file() {
                    let rm = read_manifest(&recovery_manifest, &self.recipe_sha256)?;
                    archive_path = recovery_manifest
                        .parent()
                        .unwrap()
                        .join(rm.get("archive").and_then(Value::as_str).unwrap_or(""));
                    manifest = Some(rm);
                }
                let active_m = manifest.as_ref().unwrap();
                if !archive_path.is_file() {
                    return Err("Offline R archive is missing. Run the installer containing the matching R environment to restore it, then retry.".to_string());
                }
                self.set_state("preparing", "verifying-archive", None);
                let expected_bytes = active_m
                    .get("archive_bytes")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let expected_sha = active_m
                    .get("archive_sha256")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let ap_c = archive_path.clone();
                let (actual_len, actual_sha) = tokio::task::spawn_blocking(move || {
                    let len = fs::metadata(&ap_c).map(|mt| mt.len()).unwrap_or(0);
                    let sha = sha256_file(&ap_c)?;
                    Ok::<(u64, String), String>((len, sha))
                })
                .await
                .map_err(|e| e.to_string())??;
                if actual_len != expected_bytes || actual_sha != expected_sha {
                    return Err("Offline R archive checksum failed; repair using the installer containing the matching R environment".to_string());
                }
                self.check_space(active_m).await?;
                self.set_state("preparing", "importing", None);

                let is_xz = archive_path
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.eq_ignore_ascii_case("xz"))
                    .unwrap_or(false);
                let reader: Box<dyn Read + Send> = if is_xz {
                    Box::new(XzPipeReader::open(&archive_path)?)
                } else {
                    Box::new(File::open(&archive_path).map_err(|e| e.to_string())?)
                };
                client
                    .load_image_stream(reader, Duration::from_secs(1800))
                    .await?;

                let imported_id = active_m
                    .get("image_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let cand = client
                    .inspect_image(imported_id, Duration::from_secs(15))
                    .await?
                    .ok_or_else(|| "Imported R environment not found after load".to_string())?;
                if !custom_r_image_matches_contract(&cand, &self.recipe_sha256) {
                    return Err("Imported R environment does not match its recipe".to_string());
                }
                self.set_state("preparing", "validating", None);
                let cid_ref = cand
                    .get("Id")
                    .and_then(Value::as_str)
                    .unwrap_or(imported_id);
                self.validate_environment(&client, cid_ref).await?;
                image_inspect = Some(cand);
            }

            let image_obj = image_inspect.unwrap();
            let image_id = image_obj
                .get("Id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let (repo, tag) = if let Some((r, t)) = self.legacy_ref.rsplit_once(':') {
                (r.to_string(), t.to_string())
            } else {
                (self.legacy_ref.clone(), "latest".to_string())
            };
            client
                .tag_image(&image_id, &repo, &tag)
                .await
                .map_err(|_| "Cannot assign the compatible R environment image name".to_string())?;

            let prev_id = if retained_id.as_deref() != Some(image_id.as_str()) {
                retained_id
            } else {
                old_state
                    .get("previous_image_id")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
            };
            let now_ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let mut state_val = json!({
                "schema": 1,
                "validation_schema": 1,
                "image_id": image_id,
                "recipe_sha256": self.recipe_sha256,
                "previous_image_id": prev_id,
                "validated_at": now_ts,
            });
            if let Some(parent) = state_file.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let tmp_state = state_file.with_extension("tmp");
            fs::write(
                &tmp_state,
                serde_json::to_string_pretty(&state_val).unwrap_or_default(),
            )
            .map_err(|e| e.to_string())?;
            if fs::rename(&tmp_state, &state_file).is_err() {
                let _ = fs::remove_file(&state_file);
                fs::rename(&tmp_state, &state_file).map_err(|e| e.to_string())?;
            }

            {
                let mut st = self.status.lock().unwrap();
                st.image_id = Some(image_id.clone());
                st.previous_image_id = prev_id.clone();
            }

            if prev_id.is_some() {
                if let Err(e) = self
                    .cleanup_previous_inner(&client, &mut state_val, &state_file)
                    .await
                {
                    (self.log_fn)(&format!(
                        "[R-ENV] Previous environment cleanup deferred: {}",
                        e
                    ));
                }
            }

            self.set_state("ready", "ready", None);

            if self.consume_archive {
                if let Some(m) = manifest.as_ref() {
                    if let Some(arch) = m.get("archive").and_then(Value::as_str) {
                        let _ = fs::remove_file(self.bundle_dir.join("stage").join(arch));
                        let _ = fs::remove_file(
                            self.state_dir.join("recovery").join("environment.tar.gz"),
                        );
                    }
                }
            }
            Ok(image_id)
        }
        .await;

        if let Err(ref e) = res {
            self.set_state("attention", "failed", Some(e));
        }
        res
    }

    pub async fn remove(&self, image_id: &str, confirmed: bool) -> Result<(), String> {
        if !confirmed {
            return Err("Deleting the built-in R environment requires explicit confirmation".to_string());
        }
        let _guard = self.ensure_lock.lock().await;
        let lock_path = self.state_dir.join("prepare.lock");
        let _os_lock = tokio::task::spawn_blocking(move || {
            OsFileLockGuard::acquire(&lock_path, true, 1800)
        })
        .await
        .map_err(|e| e.to_string())??;

        let client = self.podman_manager.engine_client();
        let target = client
            .inspect_image(image_id, Duration::from_secs(15))
            .await?
            .ok_or_else(|| format!("Image not found: {}", image_id))?;
        if !custom_r_image_matches_contract(&target, &self.recipe_sha256) {
            return Err("Image does not match the fixed R environment".to_string());
        }
        let target_id = target
            .get("Id")
            .and_then(Value::as_str)
            .unwrap_or(image_id)
            .to_string();

        let mut anc_filter = std::collections::HashMap::new();
        anc_filter.insert("ancestor", vec![target_id.as_str()]);
        if !client
            .list_containers(true, Some(&anc_filter), Duration::from_secs(10))
            .await?
            .is_empty()
        {
            return Err("R environment is still used by a container; finish or remove that task first".to_string());
        }

        let recovery = self.state_dir.join("recovery");
        let _ = fs::create_dir_all(&recovery);
        let archive = recovery.join("environment.tar.gz");
        let manifest_file = recovery.join("manifest.json");
        let mut valid = false;
        if manifest_file.is_file() && archive.is_file() {
            if let Ok(m) = read_manifest(&manifest_file, &self.recipe_sha256) {
                let sz = fs::metadata(&archive).map(|mt| mt.len()).unwrap_or(0);
                if m.get("image_id").and_then(Value::as_str) == Some(&target_id)
                    && Some(sz) == m.get("archive_bytes").and_then(Value::as_u64)
                    && sha256_file(&archive).ok().as_deref()
                        == m.get("archive_sha256").and_then(Value::as_str)
                {
                    valid = true;
                }
            }
        }

        if !valid {
            let size = target.get("Size").and_then(Value::as_u64).unwrap_or(0);
            let free = available_free_space(&recovery);
            if size == 0 || free < size + 512 * 1024 * 1024 {
                return Err("Insufficient space to preserve an offline R recovery archive; image was not deleted".to_string());
            }
            self.set_state("preparing", "saving-recovery", None);
            let raw_tar = recovery.join("environment.raw.tmp");
            let temp_gz = recovery.join("environment.tar.tmp");
            let export_res = client
                .export_image_to_file(&target_id, &raw_tar, Duration::from_secs(1800))
                .await;
            if let Err(e) = export_res {
                let _ = fs::remove_file(&raw_tar);
                if self.current_image_id().is_some() {
                    self.set_state("ready", "ready", None);
                }
                return Err(e);
            }
            let rt_c = raw_tar.clone();
            let tgz_c = temp_gz.clone();
            let recipe_c = self.recipe_sha256.clone();
            let tid_c = target_id.clone();
            let arch_c = archive.clone();
            let mf_c = manifest_file.clone();
            let pack_res = tokio::task::spawn_blocking(move || -> Result<(), String> {
                {
                    let mut in_f = BufReader::new(File::open(&rt_c).map_err(|e| e.to_string())?);
                    let out_f = File::create(&tgz_c).map_err(|e| e.to_string())?;
                    let mut enc = GzEncoder::new(out_f, Compression::new(6));
                    io::copy(&mut in_f, &mut enc).map_err(|e| e.to_string())?;
                    enc.finish().map_err(|e| e.to_string())?;
                }
                let _ = fs::remove_file(&rt_c);
                // Verify gzip stream CRC before deleting image
                let mut dec = GzDecoder::new(File::open(&tgz_c).map_err(|e| e.to_string())?);
                let mut sink = io::sink();
                io::copy(&mut dec, &mut sink).map_err(|e| format!("Recovery archive CRC check failed: {}", e))?;

                let arch_bytes = fs::metadata(&tgz_c).map_err(|e| e.to_string())?.len();
                let arch_sha = sha256_file(&tgz_c)?;
                let manifest = json!({
                    "schema": 1,
                    "recipe_sha256": recipe_c,
                    "image_id": tid_c,
                    "archive": "environment.tar.gz",
                    "archive_bytes": arch_bytes,
                    "archive_sha256": arch_sha,
                    "image_bytes": size,
                    "required_free_bytes": size * 2 + 512 * 1024 * 1024,
                });
                if fs::rename(&tgz_c, &arch_c).is_err() {
                    let _ = fs::remove_file(&arch_c);
                    fs::rename(&tgz_c, &arch_c).map_err(|e| e.to_string())?;
                }
                let tmp_mf = mf_c.with_extension("tmp");
                fs::write(&tmp_mf, manifest.to_string()).map_err(|e| e.to_string())?;
                if fs::rename(&tmp_mf, &mf_c).is_err() {
                    let _ = fs::remove_file(&mf_c);
                    fs::rename(&tmp_mf, &mf_c).map_err(|e| e.to_string())?;
                }
                Ok(())
            })
            .await
            .map_err(|e| e.to_string())?;
            if let Err(e) = pack_res {
                let _ = fs::remove_file(&raw_tar);
                let _ = fs::remove_file(&temp_gz);
                if self.current_image_id().is_some() {
                    self.set_state("ready", "ready", None);
                }
                return Err(e);
            }
        }

        if let Err(e) = client.remove_image(&target_id, false).await {
            if self.current_image_id().is_some() {
                self.set_state("ready", "ready", None);
            }
            return Err(e);
        }
        {
            self.status.lock().unwrap().image_id = None;
        }
        self.set_state(
            "attention",
            "removed",
            Some("R environment was removed. Use Restore environment to recover it offline."),
        );
        Ok(())
    }

    pub async fn cleanup_previous(&self, confirmed: bool) -> Result<(), String> {
        if !confirmed {
            return Err("Explicit confirmation is required".to_string());
        }
        let _guard = self.ensure_lock.lock().await;
        let lock_path = self.state_dir.join("prepare.lock");
        let _os_lock = tokio::task::spawn_blocking(move || {
            OsFileLockGuard::acquire(&lock_path, true, 1800)
        })
        .await
        .map_err(|e| e.to_string())??;

        let state_file = self.state_dir.join("active.json");
        let text = fs::read_to_string(&state_file)
            .map_err(|_| "No unused previous R environment is available".to_string())?;
        let mut state: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let client = self.podman_manager.engine_client();
        self.cleanup_previous_inner(&client, &mut state, &state_file)
            .await
    }

    async fn cleanup_previous_inner(
        &self,
        client: &OwnedEngineClient,
        state: &mut Value,
        state_file: &Path,
    ) -> Result<(), String> {
        let active_id = self
            .current_image_id()
            .ok_or_else(|| "No unused previous R environment is available".to_string())?;
        let previous = state
            .get("previous_image_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if state.get("image_id").and_then(Value::as_str) != Some(active_id.as_str())
            || previous.is_empty()
            || previous == active_id
        {
            return Err("No unused previous R environment is available".to_string());
        }
        let active = client
            .inspect_image(&active_id, Duration::from_secs(15))
            .await?
            .ok_or_else(|| "Active R environment image not found".to_string())?;
        if !custom_r_image_matches_contract(&active, &self.recipe_sha256) {
            return Err("The active R environment must be verified before cleanup".to_string());
        }
        let active_real_id = active.get("Id").and_then(Value::as_str).unwrap_or("");
        if let Ok(Some(prev_img)) = client.inspect_image(&previous, Duration::from_secs(15)).await {
            if prev_img.get("Id").and_then(Value::as_str) == Some(active_real_id) {
                return Err("The active R environment cannot be removed as a previous image".to_string());
            }
            let has_r_ver = prev_img
                .get("Config")
                .and_then(|c| c.get("Labels"))
                .and_then(|l| l.get("org.primigenius.r-version"))
                .is_some();
            if !has_r_ver {
                return Err("Previous image is not an application R environment".to_string());
            }
            let tags = prev_img
                .get("RepoTags")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for t in tags {
                if let Some(ts) = t.as_str() {
                    if !is_custom_r_runtime_local_ref(ts) {
                        return Err("Previous environment has a user-managed image name".to_string());
                    }
                }
            }
            let mut anc = std::collections::HashMap::new();
            anc.insert("ancestor", vec![previous.as_str()]);
            if !client
                .list_containers(true, Some(&anc), Duration::from_secs(10))
                .await?
                .is_empty()
            {
                return Err("Previous environment is still referenced by a container".to_string());
            }
            client.remove_image(&previous, false).await?;
        }
        if let Some(obj) = state.as_object_mut() {
            obj.insert("previous_image_id".into(), Value::Null);
        }
        let tmp = state_file.with_extension("tmp");
        fs::write(&tmp, serde_json::to_string_pretty(state).unwrap_or_default())
            .map_err(|e| e.to_string())?;
        if fs::rename(&tmp, state_file).is_err() {
            let _ = fs::remove_file(state_file);
            fs::rename(&tmp, state_file).map_err(|e| e.to_string())?;
        }
        self.status.lock().unwrap().previous_image_id = None;
        (self.log_fn)(&format!("[R-ENV] Previous environment retired: {}", previous));
        Ok(())
    }
}

use std::sync::atomic::Ordering;
