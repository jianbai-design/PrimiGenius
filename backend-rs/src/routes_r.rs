use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Multipart, Query, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use flate2::read::GzDecoder;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::cli_binder::posix_shlex_quote;
use crate::config::{resolve_real_path, slash_path, AppState, ScannedRPackage};
use crate::mirror_accel::{API_ACCEL_PREFIXES, RAW_ACCEL_PREFIXES};
use crate::offline_r::{
    is_r_image_package, r_base_packages_r_literal, r_libs_env_list, r_system_deps_prefix,
    BIOCONDUCTOR_VERSION, R_CUSTOM_IMAGE, R_LIBRARY_GENERATION,
};
use crate::plugin_registry::{get_plugin_name, load_json_file};
use crate::routes_podman::{R_DOCKER_IMAGE, R_VERSION};
use crate::routes_run::{
    collect_final_logs, display_name, evaluate_show_when, plan_analysis_output,
    prepare_analysis_output, robust_container_wait, spawn_container_log_stream_task, with_out_dir,
    LogStreamStop,
};
use crate::runtime_logs::LogCursor;
use crate::wsl_io_accel::{apply_scratch_env, CONTAINER_SCRATCH_DIR};

const R_PKG_CACHE_TTL: Duration = Duration::from_secs(120);

static RE_R_PKG_IDENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z][A-Za-z0-9._]*$").unwrap());
static RE_R_DEP_PAREN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\([^)]*\)").unwrap());
static RE_R_QUOTED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:library|require|requireNamespace|loadNamespace)\s*\(\s*["']([A-Za-z][A-Za-z0-9._]*)["']"#)
        .unwrap()
});
static RE_R_BARE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:library|require)\s*\(\s*([A-Za-z][A-Za-z0-9._]{2,})\s*[\),]"#).unwrap()
});
static RE_R_CHAR_ONLY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:library|require)\s*\(\s*([A-Za-z][A-Za-z0-9._]{2,})\s*,\s*character\.only"#)
        .unwrap()
});
static RE_R_SEARCH_QUERY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._/@:-]{2,140}$").unwrap());
static RE_R_SEARCH_PKG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z][A-Za-z0-9.]*$").unwrap());
static RE_R_PACKAGES_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^Package:\s*([A-Za-z][A-Za-z0-9.]*)\s*$").unwrap());
static RE_R_INSTALL_MUTATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:install\.packages|BiocManager::install|remotes::install_|pak::)\s*\(").unwrap()
});
static RE_R_FAIL_PKG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:compilation failed for package|installation of package|ERROR: dependencies? .* not available for package|cannot load the package)\s+['‘"]([^'’"]+)['’"]"#)
        .unwrap()
});

const R_USER_AGENT: &str = "R/4.6.1 R (4.6.1 x86_64-pc-linux-gnu x86_64 linux-gnu)";
const R_PKG_CACHE_MAX_BYTES: u64 = 1536 * 1024 * 1024; // 1.5 GiB
const R_BINARY_CACHE_TTL: Duration = Duration::from_secs(1800);

const R_CRAN_BINARY_CANDIDATES: &[&str] = &[
    "https://p3m.dev/cran/__linux__/noble/latest",
    "https://packagemanager.posit.co/cran/__linux__/noble/latest",
    "https://cran.r-universe.dev/bin/linux/noble-x86_64/4.6",
];

const R_BIOC_BINARY_BASE_CANDIDATES: &[&str] = &[
    "https://p3m.dev/bioconductor/__linux__/noble/latest",
    "https://packagemanager.posit.co/bioconductor/__linux__/noble/latest",
];

const R_PUBLIC_CRAN_HOSTS: &[&str] = &[
    "mirrors.tuna.tsinghua.edu.cn",
    "mirrors.ustc.edu.cn",
    "mirrors.nju.edu.cn",
    "mirrors.zju.edu.cn",
    "mirrors.pku.edu.cn",
    "cloud.r-project.org",
    "cran.rstudio.com",
];

const R_REPOSITORY_BUNDLES: &[(&str, &str, &str)] = &[
    (
        "tuna",
        "https://mirrors.tuna.tsinghua.edu.cn/CRAN",
        "https://mirrors.tuna.tsinghua.edu.cn/bioconductor",
    ),
    (
        "ustc",
        "https://mirrors.ustc.edu.cn/CRAN",
        "https://mirrors.ustc.edu.cn/bioc",
    ),
    (
        "nju",
        "https://mirrors.nju.edu.cn/CRAN",
        "https://mirrors.nju.edu.cn/bioconductor",
    ),
    (
        "zju",
        "https://mirrors.zju.edu.cn/CRAN",
        "https://mirrors.zju.edu.cn/bioconductor",
    ),
    (
        "global",
        "https://cloud.r-project.org",
        "https://bioconductor.org",
    ),
];

fn normalize_cran_repo_url(url: &str) -> String {
    let raw = url.trim();
    let base = if raw.is_empty() {
        "https://cloud.r-project.org".to_string()
    } else if raw.to_ascii_lowercase().starts_with("http://")
        || raw.to_ascii_lowercase().starts_with("https://")
    {
        raw.to_string()
    } else {
        format!("https://{}", raw)
    };
    base.trim_end_matches('/').to_string()
}

fn resolve_bioc_mirror_from_cran(repo_url: &str) -> String {
    let cran = normalize_cran_repo_url(repo_url);
    let host = url::Url::parse(&cran)
        .ok()
        .and_then(|u| u.host_str().map(|s| s.to_ascii_lowercase()))
        .unwrap_or_default();
    match host.as_str() {
        "mirrors.tuna.tsinghua.edu.cn" => "https://mirrors.tuna.tsinghua.edu.cn/bioconductor".into(),
        "mirrors.ustc.edu.cn" => "https://mirrors.ustc.edu.cn/bioc".into(),
        "mirrors.nju.edu.cn" => "https://mirrors.nju.edu.cn/bioconductor".into(),
        "mirrors.zju.edu.cn" => "https://mirrors.zju.edu.cn/bioconductor".into(),
        _ => "https://bioconductor.org".into(),
    }
}

fn r_string_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\r' | '\n' => out.push(' '),
            '\0' => {}
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

fn should_use_public_binaries(repo_mode: &str, cran_source: &str) -> bool {
    if matches!(
        std::env::var("PRIMIGENIUS_DISABLE_R_BINARY")
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "1" | "true" | "yes" | "on"
    ) {
        return false;
    }
    if repo_mode.trim().eq_ignore_ascii_case("auto") {
        return true;
    }
    let host = url::Url::parse(cran_source)
        .ok()
        .and_then(|u| u.host_str().map(|s| s.to_ascii_lowercase()))
        .unwrap_or_default();
    R_PUBLIC_CRAN_HOSTS.iter().any(|h| *h == host)
}

fn custom_r_binary_repos_from_env() -> Vec<String> {
    std::env::var("PRIMIGENIUS_R_BINARY_REPO")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_cran_repo_url)
        .collect()
}

#[derive(Clone)]
struct RRepoPlan {
    cran_source: String,
    bioc_source: String,
    custom_binaries: Vec<String>,
    cran_binaries: Vec<String>,
    bioc_binaries: Vec<String>,
}

fn r_repo_snapshot(state: &AppState) -> Map<String, Value> {
    let mode = state.r_runtime_repo.read().unwrap().clone();
    let mut m = Map::new();
    let cran_for_binary;
    if !mode.eq_ignore_ascii_case("auto") {
        let cran = normalize_cran_repo_url(&mode);
        let bioc = resolve_bioc_mirror_from_cran(&cran);
        cran_for_binary = cran.clone();
        m.insert("repo_mode".into(), json!(mode));
        m.insert("repos".into(), json!(cran));
        m.insert("bioc_mirror".into(), json!(bioc));
        m.insert("repo_pending".into(), json!(false));
    } else {
        let sel = state
            .r_repo_auto_cache
            .lock()
            .unwrap()
            .as_ref()
            .map(|(c, b, _)| (c.clone(), b.clone()));
        m.insert("repo_mode".into(), json!("auto"));
        match sel {
            Some((c, b)) => {
                cran_for_binary = c.clone();
                m.insert("repos".into(), json!(c));
                m.insert("bioc_mirror".into(), json!(b));
                m.insert("repo_pending".into(), json!(false));
            }
            None => {
                cran_for_binary = String::new();
                m.insert("repos".into(), Value::Null);
                m.insert("bioc_mirror".into(), Value::Null);
                m.insert("repo_pending".into(), json!(true));
            }
        }
    }
    let binary_enabled = should_use_public_binaries(&mode, &cran_for_binary);
    let mut bin_repos = custom_r_binary_repos_from_env();
    if binary_enabled {
        if let Some((ref cb, ref bb, _)) = *state.r_binary_repo_cache.lock().unwrap() {
            bin_repos.extend(cb.iter().cloned());
            bin_repos.extend(bb.iter().cloned());
        }
    }
    m.insert("binary_enabled".into(), json!(binary_enabled));
    m.insert("binary_repos".into(), json!(bin_repos));
    m
}

async fn probe_r_gzip_header(
    client: &reqwest::Client,
    url: &str,
    timeout: Duration,
) -> Option<()> {
    let mut resp = client
        .get(url)
        .header("User-Agent", R_USER_AGENT)
        .timeout(timeout)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ct.contains("text/html") {
        return None;
    }
    let mut head = [0u8; 2];
    let mut filled = 0usize;
    while filled < 2 {
        let chunk = resp.chunk().await.ok()??;
        for &b in chunk.iter() {
            head[filled] = b;
            filled += 1;
            if filled >= 2 {
                break;
            }
        }
    }
    if head == [0x1f, 0x8b] {
        Some(())
    } else {
        None
    }
}

async fn probe_r_repo_contrib(
    client: &reqwest::Client,
    repo_base: &str,
    timeout: Duration,
) -> Option<()> {
    let base = repo_base.trim_end_matches('/');
    let gz_url = format!("{}/src/contrib/PACKAGES.gz", base);
    if probe_r_gzip_header(client, &gz_url, timeout).await.is_some() {
        return Some(());
    }
    let plain_url = format!("{}/src/contrib/PACKAGES", base);
    let mut resp = client
        .get(&plain_url)
        .header("User-Agent", R_USER_AGENT)
        .timeout(timeout)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ct.contains("text/html") {
        return None;
    }
    let mut buf = Vec::new();
    while buf.len() < 4096 {
        let Some(chunk) = resp.chunk().await.ok().flatten() else {
            break;
        };
        if chunk.is_empty() {
            break;
        }
        let take = (4096 - buf.len()).min(chunk.len());
        buf.extend_from_slice(&chunk[..take]);
    }
    let text = String::from_utf8_lossy(&buf);
    if text.contains("Package:") && !text.to_ascii_lowercase().contains("<html") {
        Some(())
    } else {
        None
    }
}

async fn probe_r_binary_repos(state: &AppState, force: bool) -> (Vec<String>, Vec<String>) {
    if !force {
        let guard = state.r_binary_repo_cache.lock().unwrap();
        if let Some((ref cb, ref bb, ts)) = *guard {
            if ts.elapsed() < R_BINARY_CACHE_TTL {
                return (cb.clone(), bb.clone());
            }
        }
    }

    let timeout = Duration::from_secs(4);
    let mut cran_set = tokio::task::JoinSet::new();
    for &url in R_CRAN_BINARY_CANDIDATES {
        let client = state.http_client.clone();
        let u = url.to_string();
        cran_set.spawn(async move {
            let started = Instant::now();
            probe_r_repo_contrib(&client, &u, timeout).await?;
            Some((u, started.elapsed()))
        });
    }

    let mut bioc_set = tokio::task::JoinSet::new();
    for &base in R_BIOC_BINARY_BASE_CANDIDATES {
        let client = state.http_client.clone();
        let b = base.trim_end_matches('/').to_string();
        let probe_url = format!("{}/packages/{}/bioc", b, BIOCONDUCTOR_VERSION);
        bioc_set.spawn(async move {
            let started = Instant::now();
            probe_r_repo_contrib(&client, &probe_url, timeout).await?;
            Some((b, started.elapsed()))
        });
    }

    let mut cran_hits: Vec<(String, Duration)> = Vec::new();
    while let Some(res) = cran_set.join_next().await {
        if let Ok(Some(item)) = res {
            cran_hits.push(item);
        }
    }
    cran_hits.sort_by_key(|x| x.1);
    let mut seen_p3m_cran = false;
    let mut cran_urls: Vec<String> = Vec::new();
    for (u, _) in cran_hits {
        let is_p3m = u.starts_with("https://p3m.dev/") || u.starts_with("https://packagemanager.posit.co/");
        if is_p3m {
            if seen_p3m_cran {
                continue;
            }
            seen_p3m_cran = true;
        }
        cran_urls.push(u);
    }

    let mut bioc_hits: Vec<(String, Duration)> = Vec::new();
    while let Some(res) = bioc_set.join_next().await {
        if let Ok(Some(item)) = res {
            bioc_hits.push(item);
        }
    }
    bioc_hits.sort_by_key(|x| x.1);
    let bioc_urls: Vec<String> = if let Some((best_base, _)) = bioc_hits.first() {
        vec![
            format!("{}/packages/{}/bioc", best_base, BIOCONDUCTOR_VERSION),
            format!("{}/packages/{}/data/annotation", best_base, BIOCONDUCTOR_VERSION),
            format!("{}/packages/{}/data/experiment", best_base, BIOCONDUCTOR_VERSION),
            format!("{}/packages/{}/workflows", best_base, BIOCONDUCTOR_VERSION),
        ]
    } else {
        Vec::new()
    };

    state.sys_log(
        None,
        "R",
        &format!(
            "[R-BINARY] Probed binary repositories: CRAN=[{}], Bioc=[{}]",
            cran_urls.join(", "),
            bioc_urls.join(", ")
        ),
    );
    *state.r_binary_repo_cache.lock().unwrap() =
        Some((cran_urls.clone(), bioc_urls.clone(), Instant::now()));
    (cran_urls, bioc_urls)
}

async fn probe_r_github_proxies(state: &AppState) -> Vec<String> {
    {
        let guard = state.r_github_proxy_cache.lock().unwrap();
        if let Some((ref list, ts)) = *guard {
            if ts.elapsed() < R_BINARY_CACHE_TTL {
                return list.clone();
            }
        }
    }

    let timeout = Duration::from_secs(3);
    let target = "https://raw.githubusercontent.com/r-lib/rlang/main/DESCRIPTION";
    let mut set = tokio::task::JoinSet::new();
    for &prefix in RAW_ACCEL_PREFIXES {
        let client = state.http_client.clone();
        let p = prefix.to_string();
        let url = format!("{}{}", prefix, target);
        set.spawn(async move {
            let started = Instant::now();
            let resp = client.get(&url).timeout(timeout).send().await.ok()?;
            if !resp.status().is_success() {
                return None;
            }
            let text = resp.text().await.ok()?;
            if text.contains("Package:") {
                Some((p, started.elapsed()))
            } else {
                None
            }
        });
    }

    let mut hits: Vec<(String, Duration)> = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(Some(item)) = res {
            hits.push(item);
        }
    }
    hits.sort_by_key(|x| x.1);
    let mut ordered: Vec<String> = hits.into_iter().take(6).map(|x| x.0).collect();
    if ordered.is_empty() {
        ordered.extend(RAW_ACCEL_PREFIXES.iter().take(4).map(|s| s.to_string()));
    }
    ordered.push(String::new()); // direct GitHub fallback last
    *state.r_github_proxy_cache.lock().unwrap() = Some((ordered.clone(), Instant::now()));
    ordered
}

async fn resolve_r_repo_plan(state: &AppState, repo_url: &str) -> RRepoPlan {
    let custom_binaries = custom_r_binary_repos_from_env();
    let use_public_bin = should_use_public_binaries(repo_url, repo_url);
    if use_public_bin || repo_url.trim().eq_ignore_ascii_case("auto") {
        let ((cran_source, bioc_source), (cran_binaries, bioc_binaries)) = tokio::join!(
            resolve_r_repo_bundle(state, repo_url),
            probe_r_binary_repos(state, false)
        );
        let effective_bin = should_use_public_binaries(repo_url, &cran_source);
        return RRepoPlan {
            cran_source,
            bioc_source,
            custom_binaries,
            cran_binaries: if effective_bin { cran_binaries } else { Vec::new() },
            bioc_binaries: if effective_bin { bioc_binaries } else { Vec::new() },
        };
    }
    let (cran_source, bioc_source) = resolve_r_repo_bundle(state, repo_url).await;
    RRepoPlan {
        cran_source,
        bioc_source,
        custom_binaries,
        cran_binaries: Vec::new(),
        bioc_binaries: Vec::new(),
    }
}

async fn select_auto_r_repo_bundle(state: &AppState, force: bool) -> (String, String) {
    if !force {
        let guard = state.r_repo_auto_cache.lock().unwrap();
        if let Some((ref c, ref b, ts)) = *guard {
            if ts.elapsed() < Duration::from_secs(1800) {
                return (c.clone(), b.clone());
            }
        }
    }

    let timeout = Duration::from_secs(4);
    let mut set = tokio::task::JoinSet::new();
    for &(name, cran, bioc) in R_REPOSITORY_BUNDLES {
        let client = state.http_client.clone();
        set.spawn(async move {
            let started = Instant::now();
            let cran_url = format!("{}/src/contrib/PACKAGES.gz", cran.trim_end_matches('/'));
            let bioc_url = format!(
                "{}/packages/{}/bioc/src/contrib/PACKAGES.gz",
                bioc.trim_end_matches('/'),
                BIOCONDUCTOR_VERSION
            );
            let (cran_ok, bioc_ok) = tokio::join!(
                probe_r_gzip_header(&client, &cran_url, timeout),
                probe_r_gzip_header(&client, &bioc_url, timeout)
            );
            cran_ok?;
            bioc_ok?;
            Some((name, cran.to_string(), bioc.to_string(), started.elapsed()))
        });
    }

    let mut best: Option<(&str, String, String, Duration)> = None;
    let mut grace_deadline: Option<tokio::time::Instant> = None;
    loop {
        let next = match grace_deadline {
            Some(dl) => tokio::select! {
                res = set.join_next() => res,
                _ = tokio::time::sleep_until(dl) => break,
            },
            None => set.join_next().await,
        };
        let Some(res) = next else {
            break;
        };
        if let Ok(Some(item)) = res {
            if best.as_ref().map(|b| item.3 < b.3).unwrap_or(true) {
                best = Some(item);
            }
            if grace_deadline.is_none() {
                grace_deadline = Some(tokio::time::Instant::now() + Duration::from_millis(350));
            }
        }
    }
    set.abort_all();

    let (cran, bioc) = match best {
        Some((name, c, b, _)) => {
            state.sys_log(
                None,
                "R",
                &format!("[R-REPO] Auto selected {}: CRAN={}, Bioconductor={}", name, c, b),
            );
            (c, b)
        }
        None => {
            state.sys_log(
                None,
                "R",
                "[WARN] [R-REPO] No mirror passed auto probe; using official fallback",
            );
            (
                "https://cloud.r-project.org".into(),
                "https://bioconductor.org".into(),
            )
        }
    };
    *state.r_repo_auto_cache.lock().unwrap() = Some((cran.clone(), bioc.clone(), Instant::now()));
    (cran, bioc)
}

async fn resolve_r_repo_bundle(state: &AppState, repo_url: &str) -> (String, String) {
    if repo_url.trim().eq_ignore_ascii_case("auto") {
        return select_auto_r_repo_bundle(state, false).await;
    }
    let cran = normalize_cran_repo_url(repo_url);
    let bioc = resolve_bioc_mirror_from_cran(&cran);
    (cran, bioc)
}

fn schedule_r_repo_probe(state: Arc<AppState>) {
    if state
        .r_repo_probe_running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    tokio::spawn(async move {
        let _ = tokio::join!(
            select_auto_r_repo_bundle(&state, true),
            probe_r_binary_repos(&state, false)
        );
        state.r_repo_probe_running.store(false, Ordering::SeqCst);
    });
}

// ---- R Package Specifiers & Dependency Helpers ----

#[derive(Clone, Debug, PartialEq, Eq)]
enum RPackageSpec {
    Standard(String),
    GitHub {
        owner: String,
        repo: String,
        subdir: Option<String>,
        git_ref: Option<String>,
    },
    RUniverse {
        universe: String,
        package: String,
    },
}

fn is_safe_git_path_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg.len() <= 80
        && seg != "."
        && seg != ".."
        && seg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn is_safe_git_ref(git_ref: &str) -> bool {
    !git_ref.is_empty()
        && git_ref.len() <= 80
        && !git_ref.starts_with('/')
        && !git_ref.ends_with('/')
        && !git_ref.contains("..")
        && git_ref
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'))
}

fn parse_github_path_and_ref(raw: &str) -> Option<RPackageSpec> {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() || trimmed.len() > 220 {
        return None;
    }
    let (path_part, git_ref) = match trimmed.split_once('@') {
        Some((p, r)) => {
            let r = r.trim();
            if !is_safe_git_ref(r) {
                return None;
            }
            (p.trim_end_matches('/'), Some(r.to_string()))
        }
        None => (trimmed, None),
    };
    let parts: Vec<&str> = path_part.split('/').collect();
    if parts.len() < 2 {
        return None;
    }
    let owner = parts[0];
    let repo_raw = parts[1].strip_suffix(".git").unwrap_or(parts[1]);
    if !is_safe_git_path_segment(owner) || !is_safe_git_path_segment(repo_raw) {
        return None;
    }
    let subdir = if parts.len() > 2 {
        let sub_parts = &parts[2..];
        if sub_parts.iter().any(|s| !is_safe_git_path_segment(s)) {
            return None;
        }
        let joined = sub_parts.join("/");
        if joined.len() > 120 {
            return None;
        }
        Some(joined)
    } else {
        None
    };
    Some(RPackageSpec::GitHub {
        owner: owner.to_string(),
        repo: repo_raw.to_string(),
        subdir,
        git_ref,
    })
}

fn parse_r_package_spec(raw: &str) -> Option<RPackageSpec> {
    let sp = raw.trim();
    if sp.is_empty() || sp.len() > 240 {
        return None;
    }
    if RE_R_PKG_IDENT.is_match(sp) && sp.len() <= 100 {
        return Some(RPackageSpec::Standard(sp.to_string()));
    }

    let lower = sp.to_ascii_lowercase();
    if let Some(rest) = lower
        .strip_prefix("github::")
        .map(|_| &sp["github::".len()..])
    {
        return parse_github_path_and_ref(rest);
    }

    for prefix in ["r-universe::", "runiverse::"] {
        if lower.starts_with(prefix) {
            let rest = sp[prefix.len()..].trim().trim_matches('/');
            let (uni, pkg) = rest.split_once('/')?;
            if !uni.is_empty()
                && uni.len() <= 64
                && uni.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
                && RE_R_PKG_IDENT.is_match(pkg)
                && pkg.len() <= 100
            {
                return Some(RPackageSpec::RUniverse {
                    universe: uni.to_ascii_lowercase(),
                    package: pkg.to_string(),
                });
            }
            return None;
        }
    }

    if lower.starts_with("https://github.com/") || lower.starts_with("http://github.com/") {
        let Ok(parsed) = url::Url::parse(sp) else {
            return None;
        };
        let segs: Vec<&str> = parsed
            .path()
            .trim_matches('/')
            .split('/')
            .filter(|s| !s.is_empty())
            .collect();
        if segs.len() < 2 {
            return None;
        }
        let owner = segs[0];
        let repo = segs[1].strip_suffix(".git").unwrap_or(segs[1]);
        if !is_safe_git_path_segment(owner) || !is_safe_git_path_segment(repo) {
            return None;
        }
        if segs.len() >= 4 && segs[2] == "tree" {
            let git_ref = segs[3];
            if !is_safe_git_ref(git_ref) {
                return None;
            }
            let subdir = if segs.len() > 4 {
                let sub = &segs[4..];
                if sub.iter().any(|s| !is_safe_git_path_segment(s)) {
                    return None;
                }
                Some(sub.join("/"))
            } else {
                None
            };
            return Some(RPackageSpec::GitHub {
                owner: owner.to_string(),
                repo: repo.to_string(),
                subdir,
                git_ref: Some(git_ref.to_string()),
            });
        }
        return Some(RPackageSpec::GitHub {
            owner: owner.to_string(),
            repo: repo.to_string(),
            subdir: None,
            git_ref: None,
        });
    }

    if !sp.contains("::") && sp.contains('/') {
        return parse_github_path_and_ref(sp);
    }

    None
}

impl RPackageSpec {
    fn canonical_spec(&self) -> String {
        match self {
            RPackageSpec::Standard(p) => p.clone(),
            RPackageSpec::GitHub {
                owner,
                repo,
                subdir,
                git_ref,
            } => {
                let mut s = format!("github::{}/{}", owner, repo);
                if let Some(sub) = subdir {
                    s.push('/');
                    s.push_str(sub);
                }
                if let Some(r) = git_ref {
                    s.push('@');
                    s.push_str(r);
                }
                s
            }
            RPackageSpec::RUniverse { universe, package } => {
                format!("r-universe::{}/{}", universe, package)
            }
        }
    }

    fn installed_name_hint(&self) -> String {
        match self {
            RPackageSpec::Standard(p) => p.clone(),
            RPackageSpec::RUniverse { package, .. } => package.clone(),
            RPackageSpec::GitHub { repo, subdir, .. } => {
                if let Some(sub) = subdir {
                    let last = sub.rsplit('/').next().unwrap_or("");
                    if !matches!(last.to_ascii_lowercase().as_str(), "" | "r" | "pkg" | "package")
                        && RE_R_PKG_IDENT.is_match(last)
                    {
                        return last.to_string();
                    }
                }
                repo.clone()
            }
        }
    }

    fn is_image_package(&self) -> bool {
        matches!(self, RPackageSpec::Standard(p) if is_r_image_package(p))
    }

    fn is_github(&self) -> bool {
        matches!(self, RPackageSpec::GitHub { .. })
    }
}

fn parse_r_package_specs(pkgs: &[String]) -> Vec<RPackageSpec> {
    let mut map: HashMap<String, RPackageSpec> = HashMap::new();
    for p in pkgs {
        if let Some(spec) = parse_r_package_spec(p) {
            let key = spec.canonical_spec();
            map.entry(key).or_insert(spec);
        }
    }
    let mut v: Vec<RPackageSpec> = map.into_values().collect();
    v.sort_by(|a, b| a.canonical_spec().cmp(&b.canonical_spec()));
    v
}

fn read_r_description_fields(pkg_dir: &Path) -> HashMap<String, String> {
    let mut fields = HashMap::new();
    let Ok(text) = fs::read_to_string(pkg_dir.join("DESCRIPTION")) else {
        return fields;
    };
    let mut current: Option<String> = None;
    for raw in text.lines() {
        let line = raw.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        if line.starts_with(char::is_whitespace) {
            if let Some(ref k) = current {
                let entry = fields.entry(k.clone()).or_insert_with(String::new);
                entry.push(' ');
                entry.push_str(line.trim());
            }
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            let ks = k.trim().to_string();
            fields.insert(ks.clone(), v.trim().to_string());
            current = Some(ks);
        }
    }
    fields
}

fn parse_r_dep_requirements(val: &str) -> Vec<(String, Option<String>)> {
    let paren_re = &*RE_R_DEP_PAREN;
    let ident_re = &*RE_R_PKG_IDENT;
    let mut out = Vec::new();
    for part in val.split(',') {
        let min_ver = paren_re.find(part).and_then(|m| {
            let inner = m.as_str().trim_matches(|c| c == '(' || c == ')').trim();
            inner
                .strip_prefix(">=")
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        });
        let cleaned = paren_re.replace_all(part, "");
        let token = cleaned.split_whitespace().next().unwrap_or("").trim();
        if ident_re.is_match(token) && !is_r_image_package(token) {
            out.push((token.to_string(), min_ver));
        }
    }
    out
}

fn r_version_lt(installed: &str, required: &str) -> bool {
    let parse_segs = |v: &str| -> Option<Vec<u64>> {
        let trimmed = v.trim();
        if trimmed.is_empty() {
            return None;
        }
        let mut segs = Vec::new();
        for part in trimmed.split(|c| c == '.' || c == '-') {
            let n = part.parse::<u64>().ok()?;
            segs.push(n);
        }
        if segs.is_empty() {
            None
        } else {
            Some(segs)
        }
    };
    let (Some(a), Some(b)) = (parse_segs(installed), parse_segs(required)) else {
        return false;
    };
    let len = a.len().max(b.len());
    for i in 0..len {
        let av = *a.get(i).unwrap_or(&0);
        let bv = *b.get(i).unwrap_or(&0);
        if av < bv {
            return true;
        }
        if av > bv {
            return false;
        }
    }
    false
}

fn host_r_dependency_status(state: &AppState, roots: &[String]) -> (bool, Vec<String>, Vec<String>) {
    let pkg_set_lower = state.r_packages_cache.lock().unwrap().pkg_set_lower.clone();
    let mut seen = HashSet::new();
    let mut missing = HashSet::new();
    let mut chain = HashSet::new();

    fn visit(
        pkg: &str,
        min_ver: Option<&str>,
        r_libs_dir: &Path,
        lower_map: &HashMap<String, String>,
        seen: &mut HashSet<String>,
        missing: &mut HashSet<String>,
        chain: &mut HashSet<String>,
    ) {
        let key = pkg.to_ascii_lowercase();
        if key.is_empty() {
            return;
        }
        if is_r_image_package(pkg) {
            chain.insert(pkg.to_string());
            return;
        }
        let actual = lower_map.get(&key).cloned().unwrap_or_else(|| pkg.to_string());
        let pdir = r_libs_dir.join(&actual);
        if !pdir.is_dir() || !pdir.join("DESCRIPTION").is_file() {
            missing.insert(pkg.to_string());
            return;
        }
        if !seen.insert(key.clone()) {
            if let Some(req_v) = min_ver {
                let fields = read_r_description_fields(&pdir);
                if let Some(inst_v) = fields.get("Version") {
                    if r_version_lt(inst_v, req_v) {
                        missing.insert(actual);
                    }
                }
            }
            return;
        }
        chain.insert(actual.clone());
        let fields = read_r_description_fields(&pdir);
        if let Some(req_v) = min_ver {
            if let Some(inst_v) = fields.get("Version") {
                if r_version_lt(inst_v, req_v) {
                    missing.insert(actual.clone());
                }
            }
        }
        for dep_field in ["Depends", "Imports", "LinkingTo"] {
            if let Some(dv) = fields.get(dep_field) {
                for (dep, dep_min) in parse_r_dep_requirements(dv) {
                    visit(
                        &dep,
                        dep_min.as_deref(),
                        r_libs_dir,
                        lower_map,
                        seen,
                        missing,
                        chain,
                    );
                }
            }
        }
    }

    for r in roots {
        let pkg_hint = parse_r_package_spec(r)
            .map(|s| s.installed_name_hint())
            .unwrap_or_else(|| r.clone());
        visit(
            &pkg_hint,
            None,
            &state.r_libs_dir,
            &pkg_set_lower,
            &mut seen,
            &mut missing,
            &mut chain,
        );
    }
    let mut m: Vec<String> = missing.into_iter().collect();
    m.sort();
    let mut c: Vec<String> = chain.into_iter().collect();
    c.sort();
    (m.is_empty(), m, c)
}

fn persist_preflight_cache(state: &AppState, map: &HashMap<String, f64>) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut inner = Map::new();
    for (k, v) in map {
        inner.insert(k.clone(), json!({ "ts": v }));
    }
    let payload = json!({
        "version": 2,
        "cache": inner,
        "updated_at": now,
    });
    let _ = fs::write(
        &state.r_preflight_cache_file,
        serde_json::to_string_pretty(&payload).unwrap_or_default(),
    );
}

fn create_r_script_mount(r_code: &str, prefix: &str) -> Result<(PathBuf, Value, String), String> {
    let script_dir = std::env::temp_dir().join("primigenius_rscripts");
    fs::create_dir_all(&script_dir).map_err(|e| e.to_string())?;
    let safe_prefix: String = prefix
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    let clean_prefix = safe_prefix.trim_matches(|c| matches!(c, '.' | '_' | '-'));
    let chosen_prefix = if clean_prefix.is_empty() { "r_job" } else { clean_prefix };
    let script_name = format!("{}_{}.R", chosen_prefix, Uuid::new_v4().simple());
    let host_path = script_dir.join(&script_name);
    let mut formatted = if r_code.contains('\n') {
        r_code.to_string()
    } else {
        r_code.replace("; ", ";\n")
    };
    if !formatted.ends_with('\n') {
        formatted.push('\n');
    }
    fs::write(&host_path, formatted).map_err(|e| e.to_string())?;
    let mount = json!({
        "Type": "bind",
        "Source": script_dir.to_string_lossy().into_owned(),
        "Target": "/r_job_script",
        "ReadOnly": true,
    });
    Ok((host_path, mount, format!("/r_job_script/{}", script_name)))
}

// ---- 12 /r/* Route Handlers ----

pub async fn r_scan_deps(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let plugin_id = data.get("pluginId").and_then(Value::as_str).unwrap_or("");
    if plugin_id.is_empty() {
        return Json(json!({ "status": "error", "message": "pluginId required" })).into_response();
    }
    let Some(cfg_path) = state.plugin_registry.find_config_by_id(plugin_id) else {
        return Json(json!({ "status": "error", "message": "plugin not found" })).into_response();
    };
    let plugin_dir = cfg_path.parent().unwrap_or(&cfg_path);
    let Ok(mut cfg) = load_json_file(&cfg_path) else {
        return Json(json!({ "status": "error", "message": "failed to read config" })).into_response();
    };
    let orig_pkgs: Vec<String> = cfg
        .get("packages")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
        .unwrap_or_default();
    let script_rel = cfg.get("script").and_then(Value::as_str).unwrap_or("");
    if script_rel.is_empty() {
        return Json(json!({ "status": "success", "packages": orig_pkgs })).into_response();
    }
    let script_path = plugin_dir.join(script_rel);
    if !script_path.is_file() {
        return Json(json!({ "status": "success", "packages": orig_pkgs })).into_response();
    }
    let Ok(code_bytes) = fs::read(&script_path) else {
        return Json(json!({ "status": "success", "packages": orig_pkgs })).into_response();
    };
    let code = String::from_utf8_lossy(&code_bytes);

    let pat_quoted = &*RE_R_QUOTED;
    let pat_bare = &*RE_R_BARE;
    let pat_char_only = &*RE_R_CHAR_ONLY;

    let mut char_only_vars = HashSet::new();
    for cap in pat_char_only.captures_iter(&code) {
        char_only_vars.insert(cap[1].to_string());
    }
    let mut found = HashSet::new();
    for cap in pat_quoted.captures_iter(&code) {
        found.insert(cap[1].to_string());
    }
    for cap in pat_bare.captures_iter(&code) {
        found.insert(cap[1].to_string());
    }
    found.retain(|p| !char_only_vars.contains(p) && !is_r_image_package(p));

    let config_pkgs: HashSet<String> = orig_pkgs.iter().cloned().collect();
    let config_installed_lower: HashSet<String> = orig_pkgs
        .iter()
        .map(|p| {
            parse_r_package_spec(p)
                .map(|s| s.installed_name_hint().to_ascii_lowercase())
                .unwrap_or_else(|| p.trim().to_ascii_lowercase())
        })
        .collect();
    let mut all_pkgs: Vec<String> = orig_pkgs.clone();
    let mut seen_out: HashSet<String> = config_installed_lower.clone();
    let mut new_pkgs: Vec<String> = Vec::new();
    for p in &found {
        let lower = p.to_ascii_lowercase();
        if !config_installed_lower.contains(&lower) && seen_out.insert(lower) {
            all_pkgs.push(p.clone());
            new_pkgs.push(p.clone());
        }
    }
    all_pkgs.sort();
    new_pkgs.sort();
    if !new_pkgs.is_empty() {
        if let Some(obj) = cfg.as_object_mut() {
            obj.insert("packages".into(), json!(all_pkgs));
        }
        if let Ok(text) = serde_json::to_string_pretty(&cfg) {
            if fs::write(&cfg_path, text).is_ok() {
                state.plugin_registry.invalidate_plugin_cache();
                state.sys_log(
                    None,
                    "R",
                    &format!("Auto-detected new packages for {}: {:?}", plugin_id, new_pkgs),
                );
            }
        }
    }

    let mut detected: Vec<String> = found.into_iter().collect();
    detected.sort();
    let mut config_original: Vec<String> = config_pkgs.into_iter().collect();
    config_original.sort();

    Json(json!({
        "status": "success",
        "packages": all_pkgs,
        "detected": detected,
        "config_original": config_original,
    }))
    .into_response()
}

pub async fn r_repo_status(State(state): State<Arc<AppState>>) -> Response {
    let mut obj = Map::new();
    obj.insert("status".into(), json!("success"));
    for (k, v) in r_repo_snapshot(&state) {
        obj.insert(k, v);
    }
    Json(Value::Object(obj)).into_response()
}

pub async fn r_check_runtime(State(state): State<Arc<AppState>>) -> Response {
    let prep = state.offline_r.snapshot();
    let ready = prep.get("ready").and_then(Value::as_bool).unwrap_or(false);
    let r_state = prep
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("pending")
        .to_string();
    let phase = prep
        .get("phase")
        .and_then(Value::as_str)
        .unwrap_or("waiting")
        .to_string();
    let err = prep.get("error").and_then(Value::as_str).map(ToString::to_string);
    let img_id = prep
        .get("image_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let status_str = if ready {
        "success"
    } else if r_state == "pending" {
        "image_missing"
    } else {
        "error"
    };
    let mut obj = Map::new();
    obj.insert("status".into(), json!(status_str));
    obj.insert("message".into(), json!(err.unwrap_or(phase)));
    obj.insert("runtime_state".into(), json!(r_state));
    obj.insert("ready".into(), json!(ready));
    obj.insert("preparation".into(), prep);
    obj.insert("rscript".into(), json!(format!("Runtime: {}", img_id)));
    obj.insert("version".into(), json!(R_VERSION));
    obj.insert("bioconductor_version".into(), json!(BIOCONDUCTOR_VERSION));
    obj.insert("docker_image".into(), json!(R_DOCKER_IMAGE));
    obj.insert("custom_image".into(), json!(R_CUSTOM_IMAGE));
    obj.insert("library_generation".into(), json!(R_LIBRARY_GENERATION));
    for (k, v) in r_repo_snapshot(&state) {
        obj.insert(k, v);
    }
    Json(Value::Object(obj)).into_response()
}

pub async fn r_prepare_runtime(State(state): State<Arc<AppState>>) -> Response {
    state.offline_r.start();
    (
        StatusCode::ACCEPTED,
        Json(json!({
            "status": "accepted",
            "preparation": state.offline_r.snapshot(),
        })),
    )
        .into_response()
}

pub async fn r_cleanup_previous_runtime(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let confirmed = body
        .and_then(|Json(v)| v.get("confirmed").and_then(Value::as_bool))
        .unwrap_or(false);
    match state.offline_r.cleanup_previous(confirmed).await {
        Ok(()) => {
            *state.images_cache.lock().unwrap() = None;
            Json(json!({ "status": "success" })).into_response()
        }
        Err(e) => (
            StatusCode::CONFLICT,
            Json(json!({ "status": "error", "message": e })),
        )
            .into_response(),
    }
}

pub async fn r_set_repo(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let url = data.get("repo").and_then(Value::as_str).unwrap_or("").trim();
    if url.is_empty() {
        return Json(json!({ "status": "error", "message": "repo required" })).into_response();
    }
    let repo_mode = if url.eq_ignore_ascii_case("auto") {
        "auto".to_string()
    } else {
        normalize_cran_repo_url(url)
    };
    *state.r_runtime_repo.write().unwrap() = repo_mode.clone();
    state.save_r_runtime_state(Some(&repo_mode));
    if repo_mode == "auto" {
        schedule_r_repo_probe(Arc::clone(&state));
    }
    let mut obj = Map::new();
    obj.insert("status".into(), json!("success"));
    for (k, v) in r_repo_snapshot(&state) {
        obj.insert(k, v);
    }
    Json(Value::Object(obj)).into_response()
}

#[derive(Deserialize)]
pub struct ListPackagesQuery {
    pub refresh: Option<String>,
}

fn scan_r_libs_packages(r_libs_dir: &Path) -> (Vec<ScannedRPackage>, HashMap<String, String>) {
    let mut pkgs: Vec<ScannedRPackage> = Vec::new();
    let mut pkg_set_lower: HashMap<String, String> = HashMap::new();
    if r_libs_dir.is_dir() {
        if let Ok(rd) = fs::read_dir(r_libs_dir) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with("00LOCK") || name.starts_with('.') {
                    continue;
                }
                let pdir = entry.path();
                if !pdir.is_dir() || !pdir.join("DESCRIPTION").is_file() {
                    continue;
                }
                let fields = read_r_description_fields(&pdir);
                let Some(pn) = fields.get("Package").map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
                    continue;
                };
                let ver = fields
                    .get("Version")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "?".into());
                let mut deps_set = HashSet::new();
                for dep_field in ["Depends", "Imports", "LinkingTo"] {
                    if let Some(dv) = fields.get(dep_field) {
                        for (dep, _) in parse_r_dep_requirements(dv) {
                            deps_set.insert(dep);
                        }
                    }
                }
                let mut deps: Vec<String> = deps_set.into_iter().collect();
                deps.sort();
                pkg_set_lower.insert(pn.to_ascii_lowercase(), pn.clone());
                pkgs.push(ScannedRPackage {
                    package: pn,
                    version: ver,
                    builtin: false,
                    deps,
                });
            }
        }
    }

    let mut builtin: Vec<&str> = crate::offline_r::R_IMAGE_LIBRARY_PACKAGES.to_vec();
    builtin.sort_by_key(|s| s.to_ascii_lowercase());
    for pn in builtin {
        if !pkg_set_lower.contains_key(&pn.to_ascii_lowercase()) {
            pkgs.push(ScannedRPackage {
                package: pn.to_string(),
                version: "image".into(),
                builtin: true,
                deps: Vec::new(),
            });
        }
    }

    (pkgs, pkg_set_lower)
}

fn classify_r_packages(state: &AppState, scanned: &[ScannedRPackage]) -> Value {
    let mut deps_by_lower: HashMap<String, Vec<String>> = HashMap::new();
    for item in scanned {
        if !item.builtin {
            let deps_lower: Vec<String> = item
                .deps
                .iter()
                .map(|d| d.to_ascii_lowercase())
                .collect();
            deps_by_lower.insert(item.package.to_ascii_lowercase(), deps_lower);
        }
    }

    let all_plugins = state.plugin_registry.load_all_plugins();
    let mut plugin_direct_lower: HashSet<String> = HashSet::new();
    let mut root_sources: HashMap<String, HashSet<String>> = HashMap::new();

    for (pid, cfg) in all_plugins {
        let ptype = cfg
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        if !ptype.starts_with('r') {
            continue;
        }
        let pname = {
            let zh = get_plugin_name(&cfg, "zh");
            if !zh.is_empty() { zh } else { pid.clone() }
        };
        if let Some(arr) = cfg.get("packages").and_then(Value::as_array) {
            for raw in arr.iter().filter_map(Value::as_str) {
                let pkg_name = parse_r_package_spec(raw)
                    .map(|s| s.installed_name_hint())
                    .unwrap_or_else(|| raw.trim().to_string());
                let lower = pkg_name.to_ascii_lowercase();
                if lower.is_empty() || is_r_image_package(&pkg_name) {
                    continue;
                }
                plugin_direct_lower.insert(lower.clone());
                root_sources.entry(lower).or_default().insert(pname.clone());
            }
        }
    }

    // Implicit runtime dependency: PrimiGenius SVG device uses svglite when available
    root_sources
        .entry("svglite".to_string())
        .or_default()
        .insert("PrimiGenius SVG".to_string());

    let mut reachable_dep_lower: HashSet<String> = HashSet::new();
    let mut required_by_sets: HashMap<String, HashSet<String>> = HashMap::new();

    for (root_lower, labels) in &root_sources {
        for lbl in labels {
            required_by_sets
                .entry(root_lower.clone())
                .or_default()
                .insert(lbl.clone());
        }
        if !deps_by_lower.contains_key(root_lower) {
            continue;
        }
        let mut visited: HashSet<String> = HashSet::new();
        let mut queue: VecDeque<String> = VecDeque::new();
        visited.insert(root_lower.clone());
        queue.push_back(root_lower.clone());
        while let Some(cur) = queue.pop_front() {
            let Some(children) = deps_by_lower.get(&cur) else {
                continue;
            };
            for dep_lower in children {
                if !deps_by_lower.contains_key(dep_lower) {
                    continue;
                }
                reachable_dep_lower.insert(dep_lower.clone());
                let entry = required_by_sets.entry(dep_lower.clone()).or_default();
                for lbl in labels {
                    entry.insert(lbl.clone());
                }
                if visited.insert(dep_lower.clone()) {
                    queue.push_back(dep_lower.clone());
                }
            }
        }
    }

    let arr: Vec<Value> = scanned
        .iter()
        .map(|item| {
            let lower = item.package.to_ascii_lowercase();
            let role = if item.builtin {
                "builtin"
            } else if plugin_direct_lower.contains(&lower) {
                "plugin_direct"
            } else if reachable_dep_lower.contains(&lower) || lower == "svglite" {
                "plugin_dep"
            } else {
                "standalone"
            };
            let mut req_list: Vec<String> = if matches!(role, "plugin_direct" | "plugin_dep") {
                required_by_sets
                    .get(&lower)
                    .map(|s| s.iter().cloned().collect())
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            req_list.sort();
            let req_count = req_list.len();
            req_list.truncate(4);
            json!({
                "package": item.package,
                "version": item.version,
                "builtin": item.builtin,
                "role": role,
                "required_by": req_list,
                "required_by_count": req_count,
            })
        })
        .collect();
    Value::Array(arr)
}

pub async fn r_list_packages(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ListPackagesQuery>,
) -> Response {
    let force_refresh = q.refresh.as_deref() == Some("1");
    let (cached_hit, start_rev) = {
        let cache = state.r_packages_cache.lock().unwrap();
        let hit = if !force_refresh {
            cache.scanned.as_ref().map(|scanned| {
                let fresh = cache
                    .updated_at
                    .map(|ts| ts.elapsed() < R_PKG_CACHE_TTL)
                    .unwrap_or(false);
                (scanned.clone(), cache.revision, fresh)
            })
        } else {
            None
        };
        (hit, cache.revision)
    };

    if let Some((scanned, rev, fresh)) = cached_hit {
        if !fresh
            && state
                .r_packages_refreshing
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        {
            let bg_state = Arc::clone(&state);
            tokio::spawn(async move {
                struct ResetFlag(Arc<std::sync::atomic::AtomicBool>);
                impl Drop for ResetFlag {
                    fn drop(&mut self) {
                        self.0.store(false, Ordering::SeqCst);
                    }
                }
                let _guard = ResetFlag(Arc::clone(&bg_state.r_packages_refreshing));
                let dir = bg_state.r_libs_dir.clone();
                if let Ok((scanned_bg, pkg_set_lower)) =
                    tokio::task::spawn_blocking(move || scan_r_libs_packages(&dir)).await
                {
                    let classified = classify_r_packages(&bg_state, &scanned_bg);
                    let mut cache = bg_state.r_packages_cache.lock().unwrap();
                    if cache.revision == rev {
                        cache.scanned = Some(scanned_bg);
                        cache.packages = Some(classified);
                        cache.updated_at = Some(Instant::now());
                        cache.pkg_set_lower = pkg_set_lower;
                    }
                }
            });
        }
        let pkgs_val = classify_r_packages(&state, &scanned);
        return Json(json!({
            "status": "success",
            "packages": pkgs_val,
            "revision": rev,
        }))
        .into_response();
    }

    let dir = state.r_libs_dir.clone();
    let Ok((scanned, pkg_set_lower)) =
        tokio::task::spawn_blocking(move || scan_r_libs_packages(&dir)).await
    else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "status": "error", "message": "Failed to scan R packages" })),
        )
            .into_response();
    };

    let pkgs_val = classify_r_packages(&state, &scanned);
    let rev = {
        let mut cache = state.r_packages_cache.lock().unwrap();
        if cache.revision == start_rev || cache.scanned.is_none() {
            cache.scanned = Some(scanned);
            cache.packages = Some(pkgs_val.clone());
            cache.updated_at = Some(Instant::now());
            cache.pkg_set_lower = pkg_set_lower;
        }
        cache.revision
    };

    Json(json!({
        "status": "success",
        "packages": pkgs_val,
        "revision": rev,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct SearchPackagesQuery {
    pub q: Option<String>,
}

async fn probe_github_description_via_mirrors(
    client: &reqwest::Client,
    owner: &str,
    repo: &str,
    subdir: Option<&str>,
    git_ref: Option<&str>,
) -> Option<(String, String)> {
    let ref_part = git_ref.unwrap_or("HEAD");
    let sub_part = subdir
        .map(|s| format!("{}/", s.trim_matches('/')))
        .unwrap_or_default();
    let raw_url = format!(
        "https://raw.githubusercontent.com/{}/{}/{}/{}DESCRIPTION",
        owner, repo, ref_part, sub_part
    );
    let mut set = tokio::task::JoinSet::new();
    for &prefix in RAW_ACCEL_PREFIXES.iter().take(6) {
        let c = client.clone();
        let u = format!("{}{}", prefix, raw_url);
        set.spawn(async move {
            let resp = c.get(&u).timeout(Duration::from_secs(3)).send().await.ok()?;
            if !resp.status().is_success() {
                return None;
            }
            let text = resp.text().await.ok()?;
            if !text.contains("Package:") {
                return None;
            }
            Some(text)
        });
    }
    let mut desc_text: Option<String> = None;
    while let Some(res) = set.join_next().await {
        if let Ok(Some(txt)) = res {
            desc_text = Some(txt);
            break;
        }
    }
    set.abort_all();
    let txt = desc_text?;
    let mut pkg = None;
    let mut title = String::new();
    let mut in_title = false;
    for raw in txt.lines() {
        let line = raw.trim_end_matches('\r');
        if line.starts_with(char::is_whitespace) {
            if in_title {
                if !title.is_empty() {
                    title.push(' ');
                }
                title.push_str(line.trim());
            }
            continue;
        }
        in_title = false;
        if let Some(rest) = line.strip_prefix("Package:") {
            pkg = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("Title:") {
            title = rest.trim().to_string();
            in_title = true;
        }
    }
    Some((
        pkg?,
        title.chars().take(240).collect(),
    ))
}

async fn fetch_packages_gz_names(state: &AppState, url: &str) -> Option<Vec<String>> {
    {
        let guard = state.r_search_index_cache.lock().await;
        if let Some((names, ts)) = guard.get(url) {
            if ts.elapsed() < Duration::from_secs(1800) {
                return Some(names.clone());
            }
        }
    }
    let resp = state
        .http_client
        .get(url)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    let parsed = tokio::task::spawn_blocking(move || {
        let mut dec = GzDecoder::new(&bytes[..]);
        let mut decoded = String::new();
        if dec.read_to_string(&mut decoded).is_err() || decoded.is_empty() {
            return None;
        }
        let mut list = Vec::new();
        for cap in RE_R_PACKAGES_LINE.captures_iter(&decoded) {
            list.push(cap[1].to_string());
        }
        Some(list)
    })
    .await
    .ok()
    .flatten()?;
    let mut guard = state.r_search_index_cache.lock().await;
    guard.insert(url.to_string(), (parsed.clone(), Instant::now()));
    Some(parsed)
}

async fn race_github_api_json(client: &reqwest::Client, api_url: &str) -> Option<Value> {
    let mut set = tokio::task::JoinSet::new();
    for &prefix in API_ACCEL_PREFIXES.iter().take(4) {
        let c = client.clone();
        let u = format!("{}{}", prefix, api_url);
        set.spawn(async move {
            let resp = c
                .get(&u)
                .header("Accept", "application/vnd.github+json")
                .timeout(Duration::from_secs(4))
                .send()
                .await
                .ok()?;
            if !resp.status().is_success() {
                return None;
            }
            resp.json::<Value>().await.ok()
        });
    }
    let mut payload: Option<Value> = None;
    while let Some(res) = set.join_next().await {
        if let Ok(Some(v)) = res {
            if v.get("items").and_then(Value::as_array).is_some() {
                payload = Some(v);
                break;
            }
        }
    }
    set.abort_all();
    payload
}

async fn fetch_known_cran_bioc_names(state: &AppState) -> Option<HashSet<String>> {
    let (cran_base, bioc_base) = select_auto_r_repo_bundle(state, false).await;
    let cran_url = format!("{}/src/contrib/PACKAGES.gz", cran_base.trim_end_matches('/'));
    let bioc_base = bioc_base.trim_end_matches('/');
    let urls = [
        cran_url,
        format!("{}/packages/{}/bioc/src/contrib/PACKAGES.gz", bioc_base, BIOCONDUCTOR_VERSION),
        format!("{}/packages/{}/data/annotation/src/contrib/PACKAGES.gz", bioc_base, BIOCONDUCTOR_VERSION),
        format!("{}/packages/{}/data/experiment/src/contrib/PACKAGES.gz", bioc_base, BIOCONDUCTOR_VERSION),
        format!("{}/packages/{}/workflows/src/contrib/PACKAGES.gz", bioc_base, BIOCONDUCTOR_VERSION),
    ];
    let results = futures_util::future::join_all(
        urls.iter().map(|u| fetch_packages_gz_names(state, u)),
    )
    .await;
    // Require at least CRAN + main Bioc indices so offline failures never trigger false GitHub lookups.
    if results[0].is_none() || results[1].is_none() {
        return None;
    }
    let mut set = HashSet::new();
    for names in results.into_iter().flatten() {
        for n in names {
            set.insert(n.to_ascii_lowercase());
        }
    }
    Some(set)
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct GitHubRepoCandidate {
    owner: String,
    repo: String,
    full_name: String,
    default_branch: Option<String>,
    stars: u64,
}

fn rank_github_repo_candidates(items: &[Value], pkg: &str) -> Vec<GitHubRepoCandidate> {
    let mut cands = Vec::new();
    for item in items {
        let full_name = item.get("full_name").and_then(Value::as_str).unwrap_or("");
        let repo_name = item.get("name").and_then(Value::as_str).unwrap_or("");
        let stars = item.get("stargazers_count").and_then(Value::as_u64).unwrap_or(0);
        if full_name.is_empty() || repo_name.is_empty() {
            continue;
        }
        if stars < 5 && !repo_name.eq_ignore_ascii_case(pkg) {
            continue;
        }
        let Some((owner, repo)) = full_name.split_once('/') else {
            continue;
        };
        if !is_safe_git_path_segment(owner) || !is_safe_git_path_segment(repo) {
            continue;
        }
        let default_branch = item
            .get("default_branch")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|b| is_safe_git_ref(b))
            .map(ToString::to_string);
        cands.push(GitHubRepoCandidate {
            owner: owner.to_string(),
            repo: repo.to_string(),
            full_name: full_name.to_string(),
            default_branch,
            stars,
        });
    }
    cands.sort_by(|a, b| {
        (!a.repo.eq_ignore_ascii_case(pkg), std::cmp::Reverse(a.stars), &a.full_name)
            .cmp(&(!b.repo.eq_ignore_ascii_case(pkg), std::cmp::Reverse(b.stars), &b.full_name))
    });
    cands.truncate(4);
    cands
}

async fn verify_github_repo_r_package(
    client: &reqwest::Client,
    owner: &str,
    repo: &str,
    git_ref: Option<&str>,
    target_pkg: &str,
) -> Option<Option<String>> {
    let subdirs: [Option<&str>; 4] = [None, Some("r"), Some("R"), Some("pkg")];
    let mut set = tokio::task::JoinSet::new();
    for (idx, sub) in subdirs.into_iter().enumerate() {
        let c = client.clone();
        let o = owner.to_string();
        let r = repo.to_string();
        let gr = git_ref.map(ToString::to_string);
        let sub_owned = sub.map(ToString::to_string);
        set.spawn(async move {
            let (pkg_name, _) = probe_github_description_via_mirrors(
                &c,
                &o,
                &r,
                sub_owned.as_deref(),
                gr.as_deref(),
            )
            .await?;
            Some((idx, pkg_name, sub_owned))
        });
    }
    let mut matches: Vec<(usize, Option<String>)> = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(Some((idx, pkg_name, sub_owned))) = res {
            if pkg_name.eq_ignore_ascii_case(target_pkg) {
                matches.push((idx, sub_owned));
            }
        }
    }
    matches.sort_by_key(|x| x.0);
    matches.into_iter().next().map(|x| x.1)
}

async fn resolve_bare_non_cran_spec(
    client: &reqwest::Client,
    pkg: &str,
) -> Option<(RPackageSpec, String)> {
    let encoded: String = url::form_urlencoded::byte_serialize(pkg.as_bytes()).collect();
    let api_url = format!(
        "https://api.github.com/search/repositories?q={}+in:name&per_page=8&sort=stars&order=desc",
        encoded
    );
    if let Some(payload) = race_github_api_json(client, &api_url).await {
        if let Some(items) = payload.get("items").and_then(Value::as_array) {
            let cands = rank_github_repo_candidates(items, pkg);
            for cand in cands {
                if let Some(subdir) = verify_github_repo_r_package(
                    client,
                    &cand.owner,
                    &cand.repo,
                    cand.default_branch.as_deref(),
                    pkg,
                )
                .await
                {
                    return Some((
                        RPackageSpec::GitHub {
                            owner: cand.owner,
                            repo: cand.repo,
                            subdir,
                            git_ref: None,
                        },
                        format!("GitHub ★{}", cand.stars),
                    ));
                }
            }
        }
    }

    // Fallback: R-universe community search (only exact package name match)
    let ru_url = format!("https://r-universe.dev/api/search?q={}&limit=10", encoded);
    if let Ok(resp) = client.get(&ru_url).timeout(Duration::from_secs(4)).send().await {
        if let Ok(val) = resp.json::<Value>().await {
            if let Some(arr) = val.get("results").and_then(Value::as_array) {
                for item in arr {
                    let p = item.get("Package").and_then(Value::as_str).unwrap_or("");
                    let user = item.get("_user").and_then(Value::as_str).unwrap_or("");
                    if !p.eq_ignore_ascii_case(pkg)
                        || user.is_empty()
                        || user.eq_ignore_ascii_case("cran")
                        || user.eq_ignore_ascii_case("bioc")
                    {
                        continue;
                    }
                    if let Some(remote_url) = item.get("RemoteUrl").and_then(Value::as_str) {
                        if let Some(RPackageSpec::GitHub {
                            owner,
                            repo,
                            subdir,
                            git_ref,
                        }) = parse_r_package_spec(remote_url)
                        {
                            let remote_sub = item
                                .get("RemoteSubdir")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty() && s.split('/').all(is_safe_git_path_segment))
                                .map(ToString::to_string)
                                .or(subdir);
                            return Some((
                                RPackageSpec::GitHub {
                                    owner,
                                    repo,
                                    subdir: remote_sub,
                                    git_ref,
                                },
                                format!("GitHub via R-universe ({})", user),
                            ));
                        }
                    }
                    if let Some(ru_spec) = parse_r_package_spec(&format!("r-universe::{}/{}", user, p))
                    {
                        return Some((ru_spec, format!("R-universe ({})", user)));
                    }
                }
            }
        }
    }

    None
}

async fn expand_bare_non_cran_specs(
    state: &AppState,
    specs: &[RPackageSpec],
    sse_run_id: Option<&str>,
    sys_run_id: Option<&str>,
) -> Vec<RPackageSpec> {
    let has_candidate = specs.iter().any(|s| matches!(s, RPackageSpec::Standard(p) if !is_r_image_package(p)));
    if !has_candidate {
        return specs.to_vec();
    }
    let Some(known_lower) = fetch_known_cran_bioc_names(state).await else {
        return specs.to_vec();
    };

    let mut out = Vec::with_capacity(specs.len());
    let mut seen = HashSet::new();
    for spec in specs {
        let final_spec = match spec {
            RPackageSpec::Standard(pkg)
                if !is_r_image_package(pkg) && !known_lower.contains(&pkg.to_ascii_lowercase()) =>
            {
                if let Some((resolved, info)) = resolve_bare_non_cran_spec(&state.http_client, pkg).await {
                    let msg = format!(
                        "[R-RESOLVE] '{}' is not on CRAN/Bioconductor {}; auto-resolved to {} ({})",
                        pkg,
                        BIOCONDUCTOR_VERSION,
                        resolved.canonical_spec(),
                        info
                    );
                    if let Some(sid) = sse_run_id {
                        state.log_journal.enqueue(sid, "R", &[msg.clone()], false);
                    }
                    if sys_run_id.is_some() || sse_run_id.is_none() {
                        state.sys_log(sys_run_id, "R", &msg);
                    }
                    resolved
                } else {
                    spec.clone()
                }
            }
            _ => spec.clone(),
        };
        if seen.insert(final_spec.canonical_spec()) {
            out.push(final_spec);
        }
    }
    out
}

async fn search_github_r_repos(
    client: &reqwest::Client,
    query: &str,
) -> Vec<(String, String, String, String)> {
    let encoded: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
    let api_url = format!(
        "https://api.github.com/search/repositories?q={}+language:R+in:name&per_page=8&sort=stars&order=desc",
        encoded
    );
    let payload = race_github_api_json(client, &api_url).await;

    let mut out = Vec::new();
    let ql = query.to_ascii_lowercase();
    if let Some(items) = payload.and_then(|v| v.get("items").and_then(Value::as_array).cloned()) {
        for item in items {
            let full_name = item.get("full_name").and_then(Value::as_str).unwrap_or("");
            let repo_name = item.get("name").and_then(Value::as_str).unwrap_or("");
            let stars = item.get("stargazers_count").and_then(Value::as_u64).unwrap_or(0);
            if full_name.is_empty() || repo_name.is_empty() {
                continue;
            }
            if stars < 5 && !repo_name.to_ascii_lowercase().contains(&ql) {
                continue;
            }
            let Some(spec) = parse_r_package_spec(&format!("github::{}", full_name)) else {
                continue;
            };
            let desc = item
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let title: String = if desc.is_empty() {
                format!("{} (★{})", full_name, stars)
            } else {
                format!("{} (★{}) — {}", full_name, stars, desc)
            }
            .chars()
            .take(240)
            .collect();
            out.push((
                spec.installed_name_hint(),
                "GitHub".to_string(),
                title,
                spec.canonical_spec(),
            ));
        }
    }
    out
}

pub async fn r_search_packages(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SearchPackagesQuery>,
) -> Response {
    let query = q.q.as_deref().unwrap_or("").trim();
    let direct_spec = if query.contains('/') || query.contains("::") {
        parse_r_package_spec(query)
    } else {
        None
    };
    let query_valid = query.len() >= 2
        && query.len() <= 240
        && (RE_R_SEARCH_QUERY.is_match(query) || direct_spec.is_some());
    if !query_valid {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "status": "error",
                "message": "Enter 2-140 package characters or a GitHub repo (owner/repo)."
            })),
        )
            .into_response();
    }

    let ql = query.to_ascii_lowercase();
    if let Some(cached) = state.r_search_result_cache.get(&ql) {
        return Json(cached).into_response();
    }

    let http = &state.http_client;
    if let Some(spec) = direct_spec {
        let out_item = match &spec {
            RPackageSpec::GitHub {
                owner,
                repo,
                subdir,
                git_ref,
            } => {
                let probed = probe_github_description_via_mirrors(
                    http,
                    owner,
                    repo,
                    subdir.as_deref(),
                    git_ref.as_deref(),
                )
                .await;
                let (pkg, title) = match probed {
                    Some((p, t)) => (
                        p,
                        if t.is_empty() {
                            format!("{}/{}", owner, repo)
                        } else {
                            t
                        },
                    ),
                    None => (
                        spec.installed_name_hint(),
                        format!("{}/{} (GitHub)", owner, repo),
                    ),
                };
                json!({
                    "package": pkg,
                    "source": "GitHub",
                    "title": title,
                    "spec": spec.canonical_spec(),
                })
            }
            RPackageSpec::RUniverse { universe, package } => {
                let meta_url = format!(
                    "https://{}.r-universe.dev/api/packages/{}",
                    universe, package
                );
                let title = match http.get(&meta_url).timeout(Duration::from_secs(3)).send().await {
                    Ok(resp) if resp.status().is_success() => resp
                        .json::<Value>()
                        .await
                        .ok()
                        .and_then(|v| v.get("Title").and_then(Value::as_str).map(ToString::to_string))
                        .unwrap_or_default(),
                    _ => String::new(),
                };
                json!({
                    "package": package,
                    "source": format!("R-universe ({})", universe),
                    "title": title.chars().take(240).collect::<String>(),
                    "spec": spec.canonical_spec(),
                })
            }
            RPackageSpec::Standard(pkg) => json!({
                "package": pkg,
                "source": "CRAN",
                "title": "",
                "spec": pkg,
            }),
        };
        let payload = json!({ "status": "success", "packages": [out_item] });
        state.r_search_result_cache.insert(ql, payload.clone());
        return Json(payload).into_response();
    }

    let mut matches: Vec<(String, String, String, String)> = Vec::new();
    let pkg_valid_re = &*RE_R_SEARCH_PKG;

    // Primary: r-universe (returns CRAN, Bioconductor, and community universes)
    let ru_url = format!(
        "https://r-universe.dev/api/search?q={}&limit=30",
        url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>()
    );
    let mut ok_primary = false;
    if let Ok(resp) = http.get(&ru_url).timeout(Duration::from_secs(4)).send().await {
        if let Ok(val) = resp.json::<Value>().await {
            if let Some(arr) = val.get("results").and_then(Value::as_array) {
                ok_primary = true;
                for item in arr.iter().take(30) {
                    let pkg = item.get("Package").and_then(Value::as_str).unwrap_or("");
                    if pkg_valid_re.is_match(pkg) && pkg.to_ascii_lowercase().contains(&ql) {
                        let user = item.get("_user").and_then(Value::as_str).unwrap_or("");
                        let (source, spec) = if user.eq_ignore_ascii_case("cran") || user.is_empty() {
                            ("CRAN".to_string(), pkg.to_string())
                        } else if user.eq_ignore_ascii_case("bioc") {
                            ("Bioconductor".to_string(), pkg.to_string())
                        } else {
                            (
                                format!("R-universe ({})", user),
                                format!("r-universe::{}/{}", user.to_ascii_lowercase(), pkg),
                            )
                        };
                        let title: String = item
                            .get("Title")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .chars()
                            .take(240)
                            .collect();
                        matches.push((pkg.to_string(), source, title, spec));
                    }
                }
            }
        }
    }

    // Fallback: CRAN + Bioconductor PACKAGES.gz fetched in parallel (cached 30 min)
    if !ok_primary {
        let (cran_base, bioc_base) = select_auto_r_repo_bundle(&state, false).await;
        let cran_url = format!("{}/src/contrib/PACKAGES.gz", cran_base.trim_end_matches('/'));
        let bioc_url = format!(
            "{}/packages/{}/bioc/src/contrib/PACKAGES.gz",
            bioc_base.trim_end_matches('/'),
            BIOCONDUCTOR_VERSION
        );
        let fallback_sources = [
            (cran_url, "CRAN"),
            (bioc_url, "Bioconductor"),
        ];

        let mut futs = Vec::new();
        for (url, src) in fallback_sources {
            let st_c = Arc::clone(&state);
            futs.push(async move {
                let names = fetch_packages_gz_names(&st_c, &url).await;
                (src, names)
            });
        }

        let results = futures_util::future::join_all(futs).await;
        let mut succeeded = false;
        for (src, names_opt) in results {
            if let Some(names) = names_opt {
                succeeded = true;
                for name in names {
                    if name.to_ascii_lowercase().contains(&ql) {
                        matches.push((name.clone(), src.to_string(), String::new(), name));
                    }
                }
            }
        }

        let has_exact = matches.iter().any(|m| m.0.eq_ignore_ascii_case(&ql));
        if !has_exact {
            let gh_hits = search_github_r_repos(http, query).await;
            if !gh_hits.is_empty() {
                succeeded = true;
                matches.extend(gh_hits);
            }
        }

        if !succeeded {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({
                    "status": "error",
                    "message": "Package search failed. Check the network or change the mirror and retry."
                })),
            )
                .into_response();
        }
    } else {
        // Even when R-universe responded, search GitHub if there is no exact CRAN/Bioc/R-universe match (e.g. monocle3)
        let has_exact = matches.iter().any(|m| m.0.eq_ignore_ascii_case(&ql));
        if !has_exact {
            let gh_hits = search_github_r_repos(http, query).await;
            matches.extend(gh_hits);
        }
    }

    let source_rank = |src: &str| -> u8 {
        if src == "CRAN" {
            0
        } else if src == "Bioconductor" {
            1
        } else if src.starts_with("R-universe") {
            2
        } else {
            3
        }
    };

    let mut dedup: HashMap<String, (String, String, String, String)> = HashMap::new();
    for item in matches {
        let key = if item.1 == "GitHub" {
            item.3.to_ascii_lowercase()
        } else {
            item.0.to_ascii_lowercase()
        };
        let replace = dedup
            .get(&key)
            .map(|prev| source_rank(&item.1) < source_rank(&prev.1))
            .unwrap_or(true);
        if replace {
            dedup.insert(key, item);
        }
    }

    let mut list: Vec<(String, String, String, String)> = dedup.into_values().collect();
    list.sort_by(|a, b| {
        let al = a.0.to_ascii_lowercase();
        let bl = b.0.to_ascii_lowercase();
        (
            al != ql,
            !al.starts_with(&ql),
            source_rank(&a.1),
            al.clone(),
            a.3.clone(),
        )
            .cmp(&(bl != ql, !bl.starts_with(&ql), source_rank(&b.1), bl, b.3.clone()))
    });
    let out: Vec<Value> = list
        .into_iter()
        .take(30)
        .map(|(p, s, t, spec)| json!({ "package": p, "source": s, "title": t, "spec": spec }))
        .collect();
    let payload = json!({ "status": "success", "packages": out });
    state.r_search_result_cache.insert(ql, payload.clone());
    Json(payload).into_response()
}

pub async fn r_install_packages(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let raw_pkgs: Vec<String> = data
        .get("packages")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
        .unwrap_or_default();
    let specs = parse_r_package_specs(&raw_pkgs);
    if specs.is_empty() {
        return Json(json!({ "status": "error", "message": "packages required" })).into_response();
    }
    let pkgs: Vec<String> = specs.iter().map(RPackageSpec::canonical_spec).collect();
    let repo = data
        .get("repo")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .unwrap_or_else(|| state.r_runtime_repo.read().unwrap().clone());
    let skip_repair = data
        .get("skip_repair")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let image_pkgs: Vec<String> = specs
        .iter()
        .filter(|s| s.is_image_package())
        .map(RPackageSpec::canonical_spec)
        .collect();
    let install_pkgs: Vec<String> = specs
        .iter()
        .filter(|s| !s.is_image_package())
        .map(RPackageSpec::canonical_spec)
        .collect();

    let job_id = format!("job-{}", Uuid::new_v4().simple());
    let sse_run_id = format!("rinstall-{}", Uuid::new_v4().simple());

    let mut initial_lines = Vec::new();
    if !image_pkgs.is_empty() {
        initial_lines.push(format!(
            "[SYSTEM] Already provided by the pinned R base image: {}",
            image_pkgs.join(", ")
        ));
    }
    if install_pkgs.is_empty() {
        let _ = state.r_install_jobs.set(
            &job_id,
            json!({
                "status": "done",
                "exit_code": 0,
                "packages": pkgs,
                "sse_run_id": sse_run_id,
            }),
        );
        if !initial_lines.is_empty() {
            state.log_journal.enqueue(&sse_run_id, "R", &initial_lines, true);
        }
        return Json(json!({ "status": "success", "job_id": job_id, "run_id": sse_run_id }))
            .into_response();
    }

    let _ = state.r_install_jobs.set(
        &job_id,
        json!({
            "status": "pending",
            "exit_code": Value::Null,
            "packages": pkgs,
            "sse_run_id": sse_run_id,
        }),
    );
    if !initial_lines.is_empty() {
        state.log_journal.enqueue(&sse_run_id, "R", &initial_lines, false);
    }

    let prev_q = state.r_install_queued.fetch_add(1, Ordering::SeqCst);
    if prev_q >= 32 {
        state.r_install_queued.fetch_sub(1, Ordering::SeqCst);
        let msg = "Installation queue is full; retry after a running job completes";
        let _ = state.r_install_jobs.set(
            &job_id,
            json!({
                "status": "failed",
                "exit_code": -1,
                "error": msg,
                "packages": pkgs,
                "sse_run_id": sse_run_id,
            }),
        );
        state.log_journal.enqueue(&sse_run_id, "R", &[format!("[ERROR] {}", msg)], true);
        return Json(json!({
            "status": "error",
            "message": msg,
            "job_id": job_id,
            "run_id": sse_run_id,
        }))
        .into_response();
    }

    state.log_journal.enqueue(
        &sse_run_id,
        "R",
        &["[SYSTEM] Queued for R package installation; existing tasks retain their place.".into()],
        false,
    );

    let st_c = Arc::clone(&state);
    let jid_c = job_id.clone();
    let sse_c = sse_run_id.clone();
    tokio::spawn(async move {
        let _permit = st_c.r_install_sem.acquire().await;
        st_c.r_install_queued.fetch_sub(1, Ordering::SeqCst);
        execute_r_install_job(&st_c, &jid_c, &sse_c, &install_pkgs, &repo, skip_repair).await;
    });

    Json(json!({ "status": "success", "job_id": job_id, "run_id": sse_run_id })).into_response()
}

fn update_r_install_job(state: &AppState, job_id: &str, updates: Map<String, Value>) {
    let mut obj = state
        .r_install_jobs
        .get(job_id)
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    for (k, v) in updates {
        obj.insert(k, v);
    }
    let _ = state.r_install_jobs.set(job_id, Value::Object(obj));
}

fn r_vec_literal(items: &[String]) -> String {
    if items.is_empty() {
        "character(0)".to_string()
    } else {
        let cols: Vec<String> = items.iter().map(|s| r_string_literal(s)).collect();
        format!("c({})", cols.join(","))
    }
}

fn r_named_vec_literal(items: &HashMap<String, String>) -> String {
    if items.is_empty() {
        return "character(0)".to_string();
    }
    let mut pairs: Vec<(&String, &String)> = items.iter().collect();
    pairs.sort_by(|a, b| a.0.cmp(b.0));
    let cols: Vec<String> = pairs
        .into_iter()
        .map(|(k, v)| format!("{} = {}", r_string_literal(k), r_string_literal(v)))
        .collect();
    format!("c({})", cols.join(", "))
}

fn collect_repo_urls_for_prefetch(plan: &RRepoPlan, pkgs: &[String]) -> Vec<String> {
    let mut urls: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_unique = |u: String| {
        let trimmed = u.trim().to_string();
        if !trimmed.is_empty() && seen.insert(trimmed.clone()) {
            urls.push(trimmed);
        }
    };

    for u in &plan.custom_binaries {
        push_unique(u.clone());
    }
    for u in &plan.cran_binaries {
        push_unique(u.clone());
    }
    for u in &plan.bioc_binaries {
        push_unique(u.clone());
    }
    for sp in pkgs {
        if let Some(rest) = sp.strip_prefix("r-universe::").or_else(|| {
            if sp.len() > 12 && sp[..12].eq_ignore_ascii_case("r-universe::") {
                Some(&sp[12..])
            } else {
                None
            }
        }) {
            if let Some((uni, _)) = rest.split_once('/') {
                let uni = uni.trim();
                if !uni.is_empty() {
                    push_unique(format!("https://{}.r-universe.dev/bin/linux/noble-x86_64/4.6", uni));
                    push_unique(format!("https://{}.r-universe.dev", uni));
                }
            }
        }
    }
    push_unique(plan.cran_source.clone());
    let bioc_base = plan.bioc_source.trim_end_matches('/');
    for sub in ["bioc", "data/annotation", "data/experiment", "workflows"] {
        push_unique(format!(
            "{}/packages/{}/{}",
            bioc_base, BIOCONDUCTOR_VERSION, sub
        ));
    }
    urls
}

async fn prefetch_single_repo_index(
    client: &reqwest::Client,
    repo_url: &str,
    idx_dir: &Path,
) -> bool {
    let base = repo_url.trim_end_matches('/');
    let gz_url = format!("{}/src/contrib/PACKAGES.gz", base);
    if let Ok(resp) = client
        .get(&gz_url)
        .header("User-Agent", R_USER_AGENT)
        .timeout(Duration::from_secs(15))
        .send()
        .await
    {
        if resp.status().is_success() {
            let ct = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !ct.contains("text/html") {
                if let Ok(bytes) = resp.bytes().await {
                    if bytes.len() >= 20 && bytes[0] == 0x1f && bytes[1] == 0x8b {
                        if fs::create_dir_all(idx_dir).is_ok() {
                            let tmp = idx_dir.join(format!("PACKAGES.gz.{}.tmp", Uuid::new_v4().simple()));
                            let dst = idx_dir.join("PACKAGES.gz");
                            if fs::write(&tmp, &bytes).is_ok() {
                                let _ = fs::remove_file(idx_dir.join("PACKAGES"));
                                if fs::rename(&tmp, &dst).is_ok() {
                                    return true;
                                }
                                let _ = fs::remove_file(&dst);
                                if fs::rename(&tmp, &dst).is_ok() {
                                    return true;
                                }
                                let _ = fs::remove_file(&tmp);
                            }
                        }
                    }
                }
            }
        }
    }

    let plain_url = format!("{}/src/contrib/PACKAGES", base);
    if let Ok(resp) = client
        .get(&plain_url)
        .header("User-Agent", R_USER_AGENT)
        .timeout(Duration::from_secs(15))
        .send()
        .await
    {
        if resp.status().is_success() {
            let ct = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !ct.contains("text/html") {
                if let Ok(bytes) = resp.bytes().await {
                    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]);
                    if head.contains("Package:") && !head.to_ascii_lowercase().contains("<html") {
                        if fs::create_dir_all(idx_dir).is_ok() {
                            let tmp = idx_dir.join(format!("PACKAGES.{}.tmp", Uuid::new_v4().simple()));
                            let dst = idx_dir.join("PACKAGES");
                            if fs::write(&tmp, &bytes).is_ok() {
                                let _ = fs::remove_file(idx_dir.join("PACKAGES.gz"));
                                if fs::rename(&tmp, &dst).is_ok() {
                                    return true;
                                }
                                let _ = fs::remove_file(&dst);
                                if fs::rename(&tmp, &dst).is_ok() {
                                    return true;
                                }
                                let _ = fs::remove_file(&tmp);
                            }
                        }
                    }
                }
            }
        }
    }
    false
}

async fn prefetch_r_repo_indexes(
    state: &AppState,
    plan: &RRepoPlan,
    pkgs: &[String],
) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let idx_root = state.r_pkg_cache_dir.join("index");
    if fs::create_dir_all(&idx_root).is_err() {
        return out;
    }
    let repo_urls = collect_repo_urls_for_prefetch(plan, pkgs);
    if repo_urls.is_empty() {
        return out;
    }

    let ttl = Duration::from_secs(900);
    let sem = Arc::new(tokio::sync::Semaphore::new(8));
    let mut set = tokio::task::JoinSet::new();

    for repo_url in repo_urls {
        let digest = hex::encode(Sha256::digest(repo_url.as_bytes()));
        let key = format!("p_{}", &digest[..16]);
        let host_dir = idx_root.join(&key);
        let cont_dir = format!("/r_pkg_cache/index/{}", key);

        let fresh = ["PACKAGES.gz", "PACKAGES"].iter().any(|fname| {
            let p = host_dir.join(fname);
            fs::metadata(&p)
                .ok()
                .and_then(|m| {
                    if m.len() < 20 {
                        return None;
                    }
                    m.modified().ok()?.elapsed().ok()
                })
                .map(|age| age < ttl)
                .unwrap_or(false)
        });
        if fresh {
            out.insert(repo_url, cont_dir);
            continue;
        }

        let client = state.http_client.clone();
        let sem_c = Arc::clone(&sem);
        set.spawn(async move {
            let Ok(_permit) = sem_c.acquire().await else {
                return None;
            };
            if prefetch_single_repo_index(&client, &repo_url, &host_dir).await {
                Some((repo_url, cont_dir))
            } else {
                None
            }
        });
    }

    while let Some(res) = set.join_next().await {
        if let Ok(Some((repo_url, cont_dir))) = res {
            out.insert(repo_url, cont_dir);
        }
    }
    out
}

const R_INSTALL_ENGINE_BODY: &str = r##"
options(HTTPUserAgent = sprintf("R/%s R (%s)", getRversion(), paste(getRversion(), R.version["platform"], R.version["arch"], R.version["os"])))
options(timeout = 300, download.file.method = "libcurl", warn = 1)
Sys.setenv(ENABLE_INSTALL_COUNTING = "no", CI = "true", R_REMOTES_NO_ERRORS_FROM_WARNINGS = "true")
.libPaths(c("/r_libs", .libPaths()))

read_num_file <- function(path) {
  if (!file.exists(path)) return(NA_real_)
  val <- suppressWarnings(readLines(path, n = 1L, warn = FALSE))
  if (length(val) == 0 || !nzchar(val) || identical(trimws(val), "max")) return(NA_real_)
  suppressWarnings(as.numeric(trimws(val)))
}

detect_avail_mb <- function() {
  mem_avail_kb <- NA_real_
  if (file.exists("/proc/meminfo")) {
    mi <- suppressWarnings(readLines("/proc/meminfo", warn = FALSE))
    hit <- mi[grepl("^MemAvailable:", mi)]
    if (length(hit) == 0) hit <- mi[grepl("^MemTotal:", mi)]
    if (length(hit) > 0) {
      mem_avail_kb <- suppressWarnings(as.numeric(gsub("[^0-9]", "", hit[[1]])))
    }
  }
  cg_bytes <- read_num_file("/sys/fs/cgroup/memory.max")
  if (!is.finite(cg_bytes)) cg_bytes <- read_num_file("/sys/fs/cgroup/memory/memory.limit_in_bytes")
  vals <- numeric(0)
  if (is.finite(mem_avail_kb) && mem_avail_kb > 0) vals <- c(vals, mem_avail_kb / 1024)
  if (is.finite(cg_bytes) && cg_bytes > 0 && cg_bytes < 1e14) vals <- c(vals, cg_bytes / (1024 * 1024))
  if (length(vals) == 0) return(8192)
  min(vals)
}

cores <- suppressWarnings(as.integer(parallel::detectCores(logical = FALSE)))
if (!is.finite(cores) || is.na(cores) || cores < 1L) cores <- 1L
cores <- max(1L, min(8L, cores))
avail_mb <- detect_avail_mb()
compile_budget <- max(1L, min(cores, as.integer(floor(avail_mb / 1200))))
if (!is.finite(compile_budget) || is.na(compile_budget) || compile_budget < 1L) compile_budget <- 1L
batch_ncpus <- if (avail_mb >= 8192) min(4L, cores) else if (avail_mb >= 4096) min(2L, cores) else 1L
bin_ncpus <- suppressWarnings(as.integer(floor(avail_mb / 350)))
if (!is.finite(bin_ncpus) || is.na(bin_ncpus) || bin_ncpus < 1L) bin_ncpus <- batch_ncpus
bin_ncpus <- max(batch_ncpus, min(cores, 8L, bin_ncpus))
batch_make_j <- max(1L, as.integer(floor(compile_budget / batch_ncpus)))
single_make_j <- compile_budget
Sys.setenv(MAKEFLAGS = paste0("-j", batch_make_j))
cat(sprintf("[SYSTEM] Resources: cores=%d, avail_mem=%.0fMB, bin_ncpus=%d, batch_ncpus=%d, batch_make=-j%d, single_make=-j%d\n", cores, avail_mb, bin_ncpus, batch_ncpus, batch_make_j, single_make_j))

cache_root <- if (dir.exists("/r_pkg_cache")) "/r_pkg_cache" else file.path(tempdir(), "pg_r_cache")
index_cache_dir <- file.path(cache_root, "index")
archive_cache_dir <- file.path(cache_root, "archives")
gh_cache_dir <- file.path(cache_root, "github")
dir.create(index_cache_dir, recursive = TRUE, showWarnings = FALSE)
dir.create(archive_cache_dir, recursive = TRUE, showWarnings = FALSE)
dir.create(gh_cache_dir, recursive = TRUE, showWarnings = FALSE)

cleanup_partial_dirs <- function() {
  locks <- list.dirs("/r_libs", recursive = FALSE, full.names = TRUE)
  locks <- locks[grepl("^00LOCK", basename(locks))]
  for (lk in locks) unlink(lk, recursive = TRUE, force = TRUE)
  staged <- file.path("/r_libs", "00new")
  if (dir.exists(staged)) unlink(staged, recursive = TRUE, force = TRUE)
}
cleanup_partial_dirs()

cat("[STAGE] 1/4 Resolving repositories & package index...\n")
cat(paste0("Using CRAN mirror: ", selected_cran, "\n"))
cat(paste0("Using Bioconductor mirror: ", selected_bioc, " (version ", target_bioc_version, ")\n"))
bioc_base <- sub("/+$", "", selected_bioc)
bioc_source_repos <- c(
  BioCsoft = paste0(bioc_base, "/packages/", target_bioc_version, "/bioc"),
  BioCann = paste0(bioc_base, "/packages/", target_bioc_version, "/data/annotation"),
  BioCexp = paste0(bioc_base, "/packages/", target_bioc_version, "/data/experiment"),
  BioCworkflows = paste0(bioc_base, "/packages/", target_bioc_version, "/workflows")
)

extra_ru_bin_repos <- character(0)
extra_ru_src_repos <- character(0)
direct_repo_specs <- character(0)
gh_request_specs <- character(0)

base_pkgs <- unique(c("R", base_pkgs))

for (sp in requested_specs) {
  if (grepl("^r-universe::", sp, ignore.case = TRUE)) {
    body <- sub("^r-universe::", "", sp, ignore.case = TRUE)
    parts <- strsplit(body, "/", fixed = TRUE)[[1]]
    if (length(parts) >= 2) {
      uni <- parts[[1]]
      pkg <- parts[[2]]
      extra_ru_bin_repos <- c(extra_ru_bin_repos, paste0("https://", uni, ".r-universe.dev/bin/linux/noble-x86_64/4.6"))
      extra_ru_src_repos <- c(extra_ru_src_repos, paste0("https://", uni, ".r-universe.dev"))
      direct_repo_specs <- c(direct_repo_specs, pkg)
    }
  } else if (grepl("^github::", sp, ignore.case = TRUE) || grepl("/", sp, fixed = TRUE)) {
    gh_request_specs <- c(gh_request_specs, sp)
  } else {
    direct_repo_specs <- c(direct_repo_specs, sp)
  }
}

unique_keep_names <- function(vec) {
  vec <- vec[!is.na(vec) & nzchar(vec)]
  if (length(vec) == 0) return(character(0))
  vec[!duplicated(unname(vec))]
}

binary_first_repos <- unique_keep_names(c(
  custom_bin_repos,
  cran_bin_repos,
  bioc_bin_repos,
  extra_ru_bin_repos,
  CRAN = selected_cran,
  bioc_source_repos,
  extra_ru_src_repos
))
source_only_repos <- unique_keep_names(c(
  CRAN = selected_cran,
  bioc_source_repos,
  extra_ru_src_repos
))
options(repos = binary_first_repos)
if (length(c(custom_bin_repos, cran_bin_repos, bioc_bin_repos)) > 0) {
  cat(paste0("Using Linux binary repositories: ", paste(unique(c(custom_bin_repos, cran_bin_repos, bioc_bin_repos)), collapse = ", "), "\n"))
}

md5_string <- function(txt) {
  tf <- tempfile("md5_")
  on.exit(unlink(tf), add = TRUE)
  writeBin(charToRaw(txt), tf)
  as.character(tools::md5sum(tf))
}

fetch_single_repo_db <- function(repo_url, ttl_sec = 900) {
  key <- md5_string(repo_url)
  cpath <- file.path(index_cache_dir, paste0(key, ".rds"))
  if (file.exists(cpath)) {
    mtime <- file.info(cpath)$mtime
    age <- suppressWarnings(as.numeric(difftime(Sys.time(), mtime, units = "secs")))
    if (is.finite(age) && age >= 0 && age < ttl_sec) {
      cached <- tryCatch(readRDS(cpath), error = function(e) NULL)
      if (!is.null(cached) && is.matrix(cached) && nrow(cached) > 0) return(cached)
    }
  }
  mat <- NULL
  if (length(prefetched_index_dirs) > 0L && (repo_url %in% names(prefetched_index_dirs))) {
    pdir <- prefetched_index_dirs[[repo_url]]
    if (!is.na(pdir) && nzchar(pdir) && dir.exists(pdir) && (file.exists(file.path(pdir, "PACKAGES.gz")) || file.exists(file.path(pdir, "PACKAGES")))) {
      mat <- tryCatch({
        m <- suppressWarnings(utils::available.packages(contriburl = paste0("file://", pdir)))
        if (!is.null(m) && is.matrix(m) && nrow(m) > 0) {
          m[, "Repository"] <- utils::contrib.url(repo_url, "source")
          m
        } else NULL
      }, error = function(e) NULL)
    }
  }
  if (is.null(mat)) {
    mat <- tryCatch({
      setTimeLimit(elapsed = 45, transient = TRUE)
      on.exit(setTimeLimit(cpu = Inf, elapsed = Inf, transient = FALSE), add = TRUE)
      suppressWarnings(utils::available.packages(contriburl = utils::contrib.url(repo_url, "source")))
    }, error = function(e) NULL)
  }
  if (!is.null(mat) && is.matrix(mat) && nrow(mat) > 0) {
    tmp_rds <- paste0(cpath, ".", Sys.getpid(), ".tmp")
    ok_save <- tryCatch({ saveRDS(mat, tmp_rds); TRUE }, error = function(e) FALSE)
    if (ok_save && file.exists(tmp_rds)) {
      suppressWarnings(file.rename(tmp_rds, cpath))
    }
    if (file.exists(tmp_rds)) unlink(tmp_rds)
  }
  mat
}

gzip_bin_path <- Sys.which("gzip")
has_gzip_bin <- nzchar(gzip_bin_path)

is_valid_gzip_archive <- function(path, deep_check = FALSE) {
  if (!file.exists(path)) return(FALSE)
  sz <- suppressWarnings(file.info(path)$size)
  if (!is.finite(sz) || is.na(sz) || sz < 128) return(FALSE)
  hdr <- tryCatch(readBin(path, "raw", n = 2L), error = function(e) raw(0))
  if (!(length(hdr) == 2L && hdr[[1]] == as.raw(0x1f) && hdr[[2]] == as.raw(0x8b))) return(FALSE)
  if (isTRUE(deep_check) && has_gzip_bin) {
    rc <- suppressWarnings(tryCatch(system2(gzip_bin_path, c("-t", path), stdout = FALSE, stderr = FALSE), error = function(e) 1L))
    return(identical(as.integer(rc), 0L))
  }
  TRUE
}

stage_repo_seq <- 0L
prefetch_and_stage_archives <- function(pkgs, db, max_batch = 8L) {
  if (is.null(db) || length(pkgs) == 0L) return(db)
  staged_db <- db
  hits <- intersect(unique(pkgs), rownames(db))
  if (length(hits) == 0L) return(staged_db)

  stage_repo_seq <<- stage_repo_seq + 1L
  stage_contrib <- file.path(tempdir(), paste0("pg_stage_repo_", Sys.getpid(), "_", stage_repo_seq))
  dir.create(stage_contrib, recursive = TRUE, showWarnings = FALSE)

  has_file_col <- "File" %in% colnames(db)
  has_path_col <- "Path" %in% colnames(db)
  dl_urls <- character(0)
  dl_dests <- character(0)
  dl_tmps <- character(0)
  pkg_cache_map <- list()
  cache_hits <- 0L

  for (p in hits) {
    repo_base <- as.character(db[p, "Repository"])
    ver <- as.character(db[p, "Version"])
    if (is.na(repo_base) || !nzchar(repo_base) || is.na(ver) || !nzchar(ver)) next
    if (!grepl("^https?://", repo_base, ignore.case = TRUE)) next
    fname <- if (has_file_col && !is.na(db[p, "File"]) && nzchar(db[p, "File"])) {
      as.character(db[p, "File"])
    } else {
      paste0(p, "_", ver, ".tar.gz")
    }
    rel_url_path <- if (has_path_col && !is.na(db[p, "Path"]) && nzchar(db[p, "Path"])) {
      paste0(sub("/+$", "", as.character(db[p, "Path"])), "/", fname)
    } else {
      fname
    }
    full_url <- paste0(sub("/+$", "", repo_base), "/", rel_url_path)
    repo_key <- substr(md5_string(repo_base), 1L, 12L)
    rdir <- file.path(archive_cache_dir, repo_key)
    dir.create(rdir, recursive = TRUE, showWarnings = FALSE)
    safe_fname <- basename(fname)
    cfile <- file.path(rdir, safe_fname)
    pkg_cache_map[[p]] <- list(cfile = cfile, fname = safe_fname)
    if (is_valid_gzip_archive(cfile, deep_check = FALSE)) {
      cache_hits <- cache_hits + 1L
    } else {
      dl_urls <- c(dl_urls, full_url)
      dl_dests <- c(dl_dests, cfile)
      dl_tmps <- c(dl_tmps, paste0(cfile, ".", Sys.getpid(), ".tmp"))
    }
  }

  downloaded_ok <- 0L
  if (length(dl_urls) > 0L) {
    cat(sprintf("[PREFETCH] Downloading %d package archives concurrently (%d cached)...\n", length(dl_urls), cache_hits))
    n_dl <- length(dl_urls)
    starts <- seq.int(1L, n_dl, by = max_batch)
    for (s_idx in starts) {
      e_idx <- min(n_dl, s_idx + max_batch - 1L)
      u_chunk <- dl_urls[s_idx:e_idx]
      t_chunk <- dl_tmps[s_idx:e_idx]
      d_chunk <- dl_dests[s_idx:e_idx]
      suppressWarnings(tryCatch(
        utils::download.file(u_chunk, destfile = t_chunk, method = "libcurl", mode = "wb", quiet = TRUE),
        error = function(e) NULL
      ))
      for (k in seq_along(t_chunk)) {
        if (is_valid_gzip_archive(t_chunk[[k]], deep_check = TRUE)) {
          suppressWarnings(file.rename(t_chunk[[k]], d_chunk[[k]]))
          if (file.exists(d_chunk[[k]])) downloaded_ok <- downloaded_ok + 1L
        } else if (file.exists(t_chunk[[k]])) {
          unlink(t_chunk[[k]])
        }
      }
    }
  } else if (cache_hits > 0L) {
    cat(sprintf("[CACHE] Reusing %d cached package archives (0 downloads needed)\n", cache_hits))
  }

  staged_count <- 0L
  stage_repo_url <- paste0("file://", stage_contrib)
  for (p in names(pkg_cache_map)) {
    info <- pkg_cache_map[[p]]
    if (is_valid_gzip_archive(info$cfile, deep_check = FALSE)) {
      link_path <- file.path(stage_contrib, info$fname)
      if (file.exists(link_path)) unlink(link_path)
      linked <- suppressWarnings(file.symlink(info$cfile, link_path))
      if (!isTRUE(linked)) {
        linked <- suppressWarnings(file.copy(info$cfile, link_path, overwrite = TRUE))
      }
      if (isTRUE(linked)) {
        staged_db[p, "Repository"] <- stage_repo_url
        if (has_path_col) staged_db[p, "Path"] <- NA_character_
        if (has_file_col) staged_db[p, "File"] <- info$fname
        staged_count <- staged_count + 1L
      }
    }
  }
  if (staged_count > 0L && length(dl_urls) > 0L) {
    cat(sprintf("[PREFETCH] Ready: %d/%d archives staged locally (%d downloaded, %d cached)\n", staged_count, length(pkg_cache_map), downloaded_ok, cache_hits))
  }
  staged_db
}

combine_repo_dbs <- function(repo_urls) {
  dbs <- list()
  for (u in repo_urls) {
    db <- fetch_single_repo_db(u)
    if (!is.null(db) && is.matrix(db) && nrow(db) > 0) {
      dbs[[length(dbs) + 1L]] <- db
    }
  }
  if (length(dbs) == 0) return(NULL)
  all_cols <- unique(unlist(lapply(dbs, colnames), use.names = FALSE))
  aligned <- lapply(dbs, function(m) {
    missing_cols <- setdiff(all_cols, colnames(m))
    if (length(missing_cols) > 0) {
      pad <- matrix(NA_character_, nrow = nrow(m), ncol = length(missing_cols), dimnames = list(rownames(m), missing_cols))
      m <- cbind(m, pad)
    }
    m[, all_cols, drop = FALSE]
  })
  merged <- do.call(rbind, aligned)
  merged <- merged[!duplicated(merged[, "Package"]), , drop = FALSE]
  rownames(merged) <- merged[, "Package"]
  merged
}

binary_db <- combine_repo_dbs(binary_first_repos)
custom_bin_db <- if (length(custom_bin_repos) > 0) combine_repo_dbs(custom_bin_repos) else NULL
source_db <- NULL
get_source_db <- function() {
  if (is.null(source_db)) {
    cat("Loading source repository index...\n")
    source_db <<- combine_repo_dbs(source_only_repos)
  }
  source_db
}

available_names <- if (is.null(binary_db)) character(0) else rownames(binary_db)
dep_types <- c("Depends", "Imports", "LinkingTo")

canonicalize_pkg <- function(pkg) {
  if (is.null(pkg) || is.na(pkg) || !nzchar(pkg)) return(pkg)
  if (length(available_names) > 0) {
    hit <- available_names[tolower(available_names) == tolower(pkg)]
    if (length(hit) > 0) return(hit[[1]])
  }
  inst_dirs <- list.dirs("/r_libs", recursive = FALSE, full.names = FALSE)
  if (length(inst_dirs) > 0) {
    hit2 <- inst_dirs[tolower(inst_dirs) == tolower(pkg)]
    if (length(hit2) > 0) return(hit2[[1]])
  }
  pkg
}

normalize_pkg_vec <- function(pkgs) {
  pkgs <- unique(pkgs[!is.na(pkgs) & nzchar(pkgs)])
  if (length(pkgs) == 0) return(character(0))
  unique(vapply(pkgs, canonicalize_pkg, character(1), USE.NAMES = FALSE))
}

min_ver_req <- character(0)
record_min_versions <- function(dep_field_val) {
  if (is.null(dep_field_val) || is.na(dep_field_val) || !nzchar(dep_field_val)) return(invisible(NULL))
  parts <- strsplit(dep_field_val, ",", fixed = TRUE)[[1]]
  out_names <- character(0)
  for (pt in parts) {
    m <- regexec("\\(>=\\s*([0-9][0-9.-]*)\\s*\\)", pt)
    reg <- regmatches(pt, m)[[1]]
    ver <- if (length(reg) >= 2) trimws(reg[[2]]) else ""
    clean <- trimws(gsub("\\([^)]*\\)", "", pt))
    pkg_tok <- trimws(strsplit(clean, "[[:space:]]+")[[1]][1])
    if (!is.na(pkg_tok) && nzchar(pkg_tok) && !(pkg_tok %in% base_pkgs)) {
      out_names <- c(out_names, pkg_tok)
      if (nzchar(ver)) {
        k <- tolower(pkg_tok)
        prev <- if (k %in% names(min_ver_req)) min_ver_req[[k]] else ""
        cmp <- tryCatch(if (!nzchar(prev)) 1L else utils::compareVersion(ver, prev), error = function(e) 0L)
        if (cmp > 0L) min_ver_req[[k]] <<- ver
      }
    }
  }
  unique(out_names)
}

record_db_min_versions <- function(pkgs, db) {
  if (is.null(db) || length(pkgs) == 0) return(invisible(NULL))
  hits <- intersect(pkgs, rownames(db))
  for (p in hits) {
    for (col in dep_types) {
      if (col %in% colnames(db)) record_min_versions(db[p, col])
    }
  }
}

bioc_pinned_ver <- character(0)

# Child-process isolated check: never dlopen() .so files inside parent installer process (prevents Windows NTFS/9p rename locks).
check_pkgs_batch <- function(pkgs) {
  pkgs <- unique(pkgs[!is.na(pkgs) & nzchar(pkgs)])
  res <- list()
  if (length(pkgs) == 0) return(res)
  lib_paths <- c("/r_libs", .libPaths())
  installed_to_check <- character(0)
  for (p in pkgs) {
    found <- suppressWarnings(find.package(p, lib.loc = lib_paths, quiet = TRUE))
    if (length(found) == 0L) {
      res[[p]] <- list(ok = FALSE, err = "not installed")
    } else {
      installed_to_check <- c(installed_to_check, p)
    }
  }
  if (length(installed_to_check) == 0L) return(res)
  vf <- tempfile("pg_chk_", fileext = ".R")
  on.exit(unlink(vf), add = TRUE)
  mv_keys <- names(min_ver_req)
  mv_vals <- unname(min_ver_req)
  bp_keys <- names(bioc_pinned_ver)
  bp_vals <- unname(bioc_pinned_ver)
  esc <- function(x) gsub('"', '\\"', gsub('\\\\', '\\\\\\\\', x, fixed = TRUE), fixed = TRUE)
  lines <- c(
    '.libPaths(c("/r_libs", .libPaths()))',
    sprintf('pkgs <- c(%s)', paste(sprintf('"%s"', esc(installed_to_check)), collapse = ",")),
    sprintf('target_bioc <- "%s"', esc(target_bioc_version)),
    if (length(mv_keys) > 0) sprintf('mv <- c(%s)', paste(sprintf('"%s"="%s"', esc(mv_keys), esc(mv_vals)), collapse = ",")) else 'mv <- character(0)',
    if (length(bp_keys) > 0) sprintf('bp <- c(%s)', paste(sprintf('"%s"="%s"', esc(bp_keys), esc(bp_vals)), collapse = ",")) else 'bp <- character(0)',
    'for (p in pkgs) {',
    '  err <- tryCatch({',
    '    suppressPackageStartupMessages(loadNamespace(p, lib.loc = c("/r_libs", .libPaths())))',
    '    k <- tolower(p)',
    '    if ((k %in% names(mv)) || (k %in% names(bp))) {',
    '      iv <- as.character(utils::packageVersion(p, lib.loc = c("/r_libs", .libPaths())))',
    '      if ((k %in% names(mv)) && utils::compareVersion(iv, mv[[k]]) < 0L) stop(paste0("installed version ", iv, " below minimum ", mv[[k]]))',
    '      if ((k %in% names(bp)) && utils::compareVersion(iv, bp[[k]]) > 0L) stop(paste0("Bioc version drift: installed ", iv, " > pinned ", target_bioc, " (", bp[[k]], ")"))',
    '    }',
    '    ""',
    '  }, error = function(e) gsub("[\\r\\n\\t]+", " ", conditionMessage(e)))',
    '  if (nzchar(err)) {',
    '    cat(sprintf("CHK_ERR\\t%s\\t%s\\n", p, err))',
    '  } else {',
    '    cat(sprintf("CHK_OK\\t%s\\n", p))',
    '  }',
    '}'
  )
  writeLines(lines, vf)
  rscript_bin <- file.path(R.home("bin"), "Rscript")
  out <- suppressWarnings(system2(rscript_bin, c("--vanilla", vf), stdout = TRUE, stderr = FALSE))
  for (ln in out) {
    if (startsWith(ln, "CHK_OK\t")) {
      nm <- sub("^CHK_OK\\t", "", ln)
      res[[nm]] <- list(ok = TRUE, err = "")
    } else if (startsWith(ln, "CHK_ERR\t")) {
      body <- sub("^CHK_ERR\\t", "", ln)
      tab_pos <- regexpr("\t", body, fixed = TRUE)
      if (tab_pos > 0L) {
        nm <- substr(body, 1L, tab_pos - 1L)
        msg <- substr(body, tab_pos + 1L, nchar(body))
      } else {
        nm <- body
        msg <- "package check failed"
      }
      res[[nm]] <- list(ok = FALSE, err = msg)
    }
  }
  for (p in installed_to_check) {
    if (!(p %in% names(res))) res[[p]] <- list(ok = FALSE, err = "package check failed")
  }
  res
}

check_pkg_load <- function(pkg) {
  pkg <- canonicalize_pkg(pkg)
  if (is.null(pkg) || is.na(pkg) || !nzchar(pkg)) return(list(ok = FALSE, err = "empty package name"))
  check_pkgs_batch(pkg)[[1]]
}

pkg_is_ready <- function(pkg) isTRUE(check_pkg_load(pkg)$ok)

resolve_repo_chain <- function(pkgs, db) {
  pkgs <- normalize_pkg_vec(pkgs)
  if (length(pkgs) == 0) return(character(0))
  if (is.null(db)) return(pkgs)
  deps <- tryCatch(tools::package_dependencies(pkgs, db = db, which = dep_types, recursive = TRUE), error = function(e) list())
  chain <- normalize_pkg_vec(unique(c(pkgs, unlist(deps, use.names = FALSE))))
  chain[!(chain %in% base_pkgs)]
}

cat("[STAGE] 2/4 Resolving dependencies (CRAN / Bioconductor / GitHub / R-universe)...\n")

parse_gh_spec <- function(spec) {
  s <- trimws(sub("^github::", "", spec, ignore.case = TRUE))
  at_pos <- regexpr("@", s, fixed = TRUE)
  if (at_pos > 0L) {
    path_part <- trimws(substr(s, 1L, at_pos - 1L))
    ref <- trimws(substr(s, at_pos + 1L, nchar(s)))
  } else {
    path_part <- s
    ref <- "HEAD"
  }
  if (!nzchar(ref) || identical(ref, "*release")) ref <- "HEAD"
  segs <- strsplit(path_part, "/", fixed = TRUE)[[1]]
  segs <- segs[nzchar(segs)]
  if (length(segs) < 2L) stop(paste0("Invalid GitHub package specifier: ", spec))
  subdir <- if (length(segs) > 2L) paste(segs[3:length(segs)], collapse = "/") else ""
  list(owner = segs[[1]], repo = sub("\\.git$", "", segs[[2]]), subdir = subdir, ref = ref)
}

download_gh_tarball <- function(owner, repo, ref) {
  safe_ref <- gsub("[^A-Za-z0-9._-]+", "_", ref)
  cfile <- file.path(gh_cache_dir, paste0(owner, "__", repo, "__", safe_ref, ".tar.gz"))
  ttl <- if (ref %in% c("HEAD", "main", "master")) 86400 else 365 * 86400
  if (file.exists(cfile) && isTRUE(file.info(cfile)$size >= 128)) {
    age <- suppressWarnings(as.numeric(difftime(Sys.time(), file.info(cfile)$mtime, units = "secs")))
    hdr <- tryCatch(readBin(cfile, "raw", n = 2L), error = function(e) raw(0))
    if (length(hdr) == 2L && hdr[[1]] == as.raw(0x1f) && hdr[[2]] == as.raw(0x8b) && is.finite(age) && age < ttl) {
      cat(sprintf("[GITHUB-CACHE] Reusing cached archive for %s/%s@%s\n", owner, repo, ref))
      return(cfile)
    }
  }
  raw_url <- paste0("https://github.com/", owner, "/", repo, "/archive/", ref, ".tar.gz")
  proxies <- unique(c(github_proxies, ""))
  for (px in proxies) {
    dl_url <- paste0(px, raw_url)
    tmp_tar <- paste0(cfile, ".", Sys.getpid(), ".tmp")
    cat(sprintf("[GITHUB] Downloading %s/%s@%s via %s\n", owner, repo, ref, if (nzchar(px)) px else "direct"))
    ok_dl <- tryCatch({
      status <- utils::download.file(dl_url, destfile = tmp_tar, method = "libcurl", mode = "wb", quiet = TRUE)
      isTRUE(status == 0L) && file.exists(tmp_tar) && isTRUE(file.info(tmp_tar)$size >= 128)
    }, error = function(e) FALSE)
    if (ok_dl) {
      hdr <- tryCatch(readBin(tmp_tar, "raw", n = 2L), error = function(e) raw(0))
      if (length(hdr) == 2L && hdr[[1]] == as.raw(0x1f) && hdr[[2]] == as.raw(0x8b)) {
        suppressWarnings(file.rename(tmp_tar, cfile))
        if (file.exists(cfile)) return(cfile)
        return(tmp_tar)
      }
    }
    if (file.exists(tmp_tar)) unlink(tmp_tar)
  }
  stop(paste0("Failed to download GitHub archive for ", owner, "/", repo, "@", ref))
}

gh_seen_specs <- character(0)
gh_nodes <- list()
gh_install_order <- list()
gh_stage_root <- file.path(tempdir(), "pg_gh_src")
dir.create(gh_stage_root, recursive = TRUE, showWarnings = FALSE)
gh_unpack_seq <- 0L

resolve_gh_tree <- function(spec, top_level = FALSE) {
  parsed <- parse_gh_spec(spec)
  norm_key <- paste0(tolower(parsed$owner), "/", tolower(parsed$repo), if (nzchar(parsed$subdir)) paste0("/", parsed$subdir) else "", "@", parsed$ref)
  if (norm_key %in% gh_seen_specs) {
    if (top_level) {
      for (i in seq_along(gh_install_order)) {
        if (identical(gh_install_order[[i]]$key, norm_key)) gh_install_order[[i]]$top_level <<- TRUE
      }
    }
    return(invisible(NULL))
  }
  gh_seen_specs <<- c(gh_seen_specs, norm_key)

  tar_path <- download_gh_tarball(parsed$owner, parsed$repo, parsed$ref)
  gh_unpack_seq <<- gh_unpack_seq + 1L
  exdir <- file.path(gh_stage_root, paste0("pkg_", gh_unpack_seq))
  dir.create(exdir, recursive = TRUE, showWarnings = FALSE)
  utils::untar(tar_path, exdir = exdir)
  top_dirs <- list.dirs(exdir, recursive = FALSE, full.names = TRUE)
  if (length(top_dirs) == 0L) stop(paste0("Empty GitHub archive for ", spec))
  src_dir <- if (nzchar(parsed$subdir)) file.path(top_dirs[[1]], parsed$subdir) else top_dirs[[1]]
  desc_path <- file.path(src_dir, "DESCRIPTION")
  if (!file.exists(desc_path)) stop(paste0("DESCRIPTION not found in GitHub repo: ", spec))

  dcf <- read.dcf(desc_path)
  pkg_name <- trimws(as.character(dcf[1, "Package"]))
  if (!nzchar(pkg_name)) stop(paste0("Missing Package name in DESCRIPTION for ", spec))

  rem_names <- character(0)
  if ("Remotes" %in% colnames(dcf) && !is.na(dcf[1, "Remotes"]) && nzchar(dcf[1, "Remotes"])) {
    rems <- trimws(strsplit(as.character(dcf[1, "Remotes"]), ",", fixed = TRUE)[[1]])
    rems <- rems[nzchar(rems)]
    for (rem in rems) {
      if (grepl("^bioc::", rem, ignore.case = TRUE) || grepl("^cran::", rem, ignore.case = TRUE)) {
        pkg_ref <- sub("@.*$", "", sub("^(bioc|cran)::", "", rem, ignore.case = TRUE))
        direct_repo_specs <<- c(direct_repo_specs, trimws(pkg_ref))
      } else if (grepl("^https?://", rem, ignore.case = TRUE) || grepl("^url::", rem, ignore.case = TRUE)) {
        cat(paste0("WARN: Unsupported URL remote skipped: ", rem, "\n"))
      } else if (grepl("/", rem, fixed = TRUE)) {
        rem_spec <- if (grepl("^github::", rem, ignore.case = TRUE)) rem else paste0("github::", rem)
        tryCatch({
          rem_pkg <- resolve_gh_tree(rem_spec, top_level = FALSE)
          if (!is.null(rem_pkg) && nzchar(rem_pkg)) rem_names <- c(rem_names, rem_pkg)
        }, error = function(e) {
          cat(paste0("ERR: Failed resolving remote ", rem_spec, ": ", conditionMessage(e), "\n"))
          stop(e)
        })
      }
    }
  }

  dep_pkgs <- character(0)
  for (col in dep_types) {
    if (col %in% colnames(dcf) && !is.na(dcf[1, col])) {
      dep_pkgs <- c(dep_pkgs, record_min_versions(as.character(dcf[1, col])))
    }
  }
  dep_pkgs <- unique(dep_pkgs[!(dep_pkgs %in% base_pkgs)])
  direct_repo_specs <<- c(direct_repo_specs, dep_pkgs)

  node <- list(pkg = pkg_name, dir = src_dir, spec = spec, key = norm_key, deps = dep_pkgs, top_level = top_level)
  gh_nodes[[pkg_name]] <<- node
  gh_install_order[[length(gh_install_order) + 1L]] <<- node
  pkg_name
}

for (gsp in gh_request_specs) {
  resolve_gh_tree(gsp, top_level = TRUE)
}

gh_pkg_names <- names(gh_nodes)
direct_repo_specs <- setdiff(unique(direct_repo_specs), c(base_pkgs, gh_pkg_names))
record_db_min_versions(direct_repo_specs, binary_db)
all_repo_chain <- setdiff(resolve_repo_chain(direct_repo_specs, binary_db), c(base_pkgs, gh_pkg_names))
record_db_min_versions(all_repo_chain, binary_db)
if (!is.null(binary_db) && ("Repository" %in% colnames(binary_db)) && ("Version" %in% colnames(binary_db))) {
  bioc_pat <- paste0("/packages/", target_bioc_version, "/")
  for (p in intersect(all_repo_chain, rownames(binary_db))) {
    repo_val <- as.character(binary_db[p, "Repository"])
    ver_val <- as.character(binary_db[p, "Version"])
    if (!is.na(repo_val) && grepl(bioc_pat, repo_val, fixed = TRUE) && !is.na(ver_val) && nzchar(ver_val)) {
      bioc_pinned_ver[[tolower(p)]] <- ver_val
    }
  }
}

cat("[STAGE] 3/4 Installing packages (binary-first)...\n")

pre_checks <- check_pkgs_batch(all_repo_chain)
verified_ok <- all_repo_chain[vapply(all_repo_chain, function(p) isTRUE(pre_checks[[p]]$ok), logical(1))]
missing_repo <- all_repo_chain[!vapply(all_repo_chain, function(p) isTRUE(pre_checks[[p]]$ok), logical(1))]
if (length(missing_repo) > 0) {
  cleanup_partial_dirs()
  for (mp in missing_repo) {
    err_msg <- pre_checks[[mp]]$err
    if (grepl("^Bioc version drift:", err_msg)) {
      cat(sprintf("[BIOC-ALIGN] %s (%s); cleaning drifted copy before reinstalling pinned Bioconductor %s package...\n", mp, err_msg, target_bioc_version))
      target_dir <- file.path("/r_libs", mp)
      if (dir.exists(target_dir)) unlink(target_dir, recursive = TRUE, force = TRUE)
    } else if (grepl("cannot open shared object|unable to load|corrupt|Error", err_msg, ignore.case = TRUE)) {
      target_dir <- file.path("/r_libs", mp)
      if (dir.exists(target_dir)) unlink(target_dir, recursive = TRUE, force = TRUE)
    }
  }
  bin_repo_prefixes <- unique_keep_names(c(custom_bin_repos, cran_bin_repos, bioc_bin_repos, extra_ru_bin_repos))
  bin_contrib_prefixes <- if (length(bin_repo_prefixes) > 0L) utils::contrib.url(bin_repo_prefixes, "source") else character(0)
  needs_native_compile <- FALSE
  if (!is.null(binary_db)) {
    has_nc_col <- "NeedsCompilation" %in% colnames(binary_db)
    for (mp in intersect(missing_repo, rownames(binary_db))) {
      repo_val <- as.character(binary_db[mp, "Repository"])
      from_bin <- any(vapply(bin_contrib_prefixes, function(pre) startsWith(repo_val, pre), logical(1)))
      if (!from_bin) {
        nc_val <- if (has_nc_col) tolower(trimws(as.character(binary_db[mp, "NeedsCompilation"]))) else "yes"
        if (!identical(nc_val, "no")) {
          needs_native_compile <- TRUE
          break
        }
      }
    }
  }
  install_ncpus <- if (needs_native_compile) batch_ncpus else bin_ncpus
  staged_binary_db <- prefetch_and_stage_archives(missing_repo, binary_db)
  cat(sprintf("Installing %d CRAN/Bioconductor packages via binary-first repositories (Ncpus=%d)...\n", length(missing_repo), install_ncpus))
  Sys.setenv(MAKEFLAGS = paste0("-j", batch_make_j))
  withCallingHandlers(tryCatch({
    utils::install.packages(
      missing_repo,
      lib = "/r_libs",
      repos = binary_first_repos,
      available = staged_binary_db,
      dependencies = dep_types,
      Ncpus = install_ncpus,
      clean = TRUE
    )
  }, error = function(e) {
    cat("ERR: ", conditionMessage(e), "\n", sep = "")
  }), warning = function(w) {
    cat("WARN: ", conditionMessage(w), "\n", sep = "")
    invokeRestart("muffleWarning")
  })
}

topo_sort_pkgs <- function(pkgs, db) {
  if (length(pkgs) <= 1L) return(pkgs)
  adj <- list()
  for (p in pkgs) {
    deps <- if (!is.null(db) && p %in% rownames(db)) {
      unlist(tryCatch(tools::package_dependencies(p, db = db, which = dep_types, recursive = TRUE), error = function(e) list()), use.names = FALSE)
    } else character(0)
    adj[[p]] <- intersect(deps, pkgs)
  }
  visited <- character(0)
  order_out <- character(0)
  dfs <- function(node) {
    if (node %in% visited) return()
    visited <<- c(visited, node)
    for (d in adj[[node]]) dfs(d)
    order_out <<- c(order_out, node)
  }
  for (p in pkgs) dfs(p)
  order_out
}

is_abi_or_so_error <- function(msg) {
  grepl("cannot open shared object file|undefined symbol|unable to load shared object|lib[A-Za-z0-9_+.-]+\\.so", msg, ignore.case = TRUE)
}

wipe_broken_pkg <- function(pkg) {
  cleanup_partial_dirs()
  target_dir <- file.path("/r_libs", pkg)
  if (dir.exists(target_dir)) unlink(target_dir, recursive = TRUE, force = TRUE)
}

rebuild_repo_pkg_from_source <- function(pkg) {
  sdb <- get_source_db()
  if (is.null(sdb) || !(pkg %in% rownames(sdb))) {
    cat(sprintf("WARN: %s not found in source repositories; keeping best available copy\n", pkg))
    return(FALSE)
  }
  for (mj in unique(c(single_make_j, 1L))) {
    Sys.setenv(MAKEFLAGS = paste0("-j", mj))
    cat(sprintf("[SOURCE-BUILD] Building %s from source (MAKEFLAGS=-j%d)...\n", pkg, mj))
    wipe_broken_pkg(pkg)
    withCallingHandlers(tryCatch({
      utils::install.packages(
        pkg,
        lib = "/r_libs",
        repos = source_only_repos,
        available = sdb,
        type = "source",
        dependencies = dep_types,
        Ncpus = 1L,
        clean = TRUE
      )
    }, error = function(e) {
      cat("ERR: ", conditionMessage(e), "\n", sep = "")
    }), warning = function(w) {
      cat("WARN: ", conditionMessage(w), "\n", sep = "")
      invokeRestart("muffleWarning")
    })
    if (isTRUE(check_pkg_load(pkg)$ok)) return(TRUE)
  }
  FALSE
}

verify_and_repair_repo_chain <- function(chain, touched = chain) {
  if (length(chain) == 0L || length(touched) == 0L) return(character(0))
  rev_deps <- if (!is.null(binary_db)) {
    unlist(tryCatch(
      tools::package_dependencies(touched, db = binary_db, which = dep_types, reverse = TRUE, recursive = TRUE),
      error = function(e) list()
    ), use.names = FALSE)
  } else character(0)
  verify_targets <- unique(intersect(c(touched, rev_deps), chain))
  if (length(verify_targets) == 0L) return(character(0))
  checks <- check_pkgs_batch(verify_targets)
  ok_now <- verify_targets[vapply(verify_targets, function(p) isTRUE(checks[[p]]$ok), logical(1))]
  broken <- setdiff(verify_targets, ok_now)
  verified_ok <<- unique(c(setdiff(verified_ok, verify_targets), ok_now))
  if (length(broken) == 0L) return(character(0))
  ordered_broken <- topo_sort_pkgs(broken, binary_db)
  repaired_any <- character(0)
  for (pkg in ordered_broken) {
    recheck <- check_pkg_load(pkg)
    if (isTRUE(recheck$ok)) {
      verified_ok <<- unique(c(verified_ok, pkg))
      next
    }
    if (is_abi_or_so_error(recheck$err)) {
      cat(sprintf("[ABI-FALLBACK] %s binary failed to load (%s); rebuilding from source...\n", pkg, recheck$err))
    } else {
      cat(sprintf("[REPAIR] %s failed load check (%s); retrying from source...\n", pkg, recheck$err))
    }
    if (isTRUE(rebuild_repo_pkg_from_source(pkg))) {
      verified_ok <<- unique(c(verified_ok, pkg))
      repaired_any <- c(repaired_any, pkg)
    }
  }
  recheck_targets <- unique(intersect(c(broken, if (length(repaired_any) > 0L && !is.null(binary_db)) {
    unlist(tryCatch(
      tools::package_dependencies(repaired_any, db = binary_db, which = dep_types, reverse = TRUE, recursive = TRUE),
      error = function(e) list()
    ), use.names = FALSE)
  } else character(0)), chain))
  after <- check_pkgs_batch(recheck_targets)
  ok_after <- recheck_targets[vapply(recheck_targets, function(p) isTRUE(after[[p]]$ok), logical(1))]
  verified_ok <<- unique(c(setdiff(verified_ok, recheck_targets), ok_after))
  setdiff(recheck_targets, ok_after)
}

still_broken_deps <- verify_and_repair_repo_chain(all_repo_chain, missing_repo)
if (length(still_broken_deps) > 0 && length(gh_install_order) > 0) {
  cat(paste0("ERR: Dependency chain still incomplete before GitHub install: ", paste(still_broken_deps, collapse = ", "), "\n"))
}

install_local_gh_node <- function(node) {
  pkg <- node$pkg
  # Skip already-ready transitive remotes; on preflight also skip already-ready top-level targets.
  if ((!isTRUE(node$top_level) || isTRUE(skip_repair)) && pkg_is_ready(pkg)) {
    cat(sprintf("[GITHUB] Dependency %s already installed and verified; skipping rebuild\n", pkg))
    return(TRUE)
  }
  if (!is.null(custom_bin_db) && (pkg %in% rownames(custom_bin_db))) {
    cat(sprintf("[BINARY-REPO] Installing %s from prebuilt binary repository...\n", pkg))
    wipe_broken_pkg(pkg)
    withCallingHandlers(tryCatch({
      utils::install.packages(
        pkg,
        lib = "/r_libs",
        repos = custom_bin_repos,
        available = custom_bin_db,
        dependencies = FALSE,
        Ncpus = 1L,
        clean = TRUE
      )
    }, error = function(e) cat("ERR: ", conditionMessage(e), "\n", sep = "")),
    warning = function(w) { cat("WARN: ", conditionMessage(w), "\n", sep = ""); invokeRestart("muffleWarning") })
    if (pkg_is_ready(pkg)) return(TRUE)
    cat(sprintf("[ABI-FALLBACK] Prebuilt binary for %s failed verification; compiling from GitHub source...\n", pkg))
  }

  for (mj in unique(c(single_make_j, 1L))) {
    Sys.setenv(MAKEFLAGS = paste0("-j", mj))
    cat(sprintf("[GITHUB-BUILD] Compiling & installing %s from %s (MAKEFLAGS=-j%d)...\n", pkg, node$spec, mj))
    wipe_broken_pkg(pkg)
    withCallingHandlers(tryCatch({
      utils::install.packages(
        node$dir,
        repos = NULL,
        type = "source",
        lib = "/r_libs",
        INSTALL_opts = c("--no-multiarch"),
        clean = TRUE
      )
    }, error = function(e) {
      cat("ERR: ", conditionMessage(e), "\n", sep = "")
    }), warning = function(w) {
      cat("WARN: ", conditionMessage(w), "\n", sep = "")
      invokeRestart("muffleWarning")
    })
    chk <- check_pkg_load(pkg)
    if (isTRUE(chk$ok)) return(TRUE)
    cat(sprintf("ERR: %s verification after build failed: %s\n", pkg, chk$err))
  }
  FALSE
}

for (node in gh_install_order) {
  if (isTRUE(install_local_gh_node(node))) {
    verified_ok <- unique(c(verified_ok, node$pkg))
  }
}

cleanup_partial_dirs()
cat("[STAGE] 4/4 Verifying installed packages & dynamic library ABI...\n")
final_verify_pkgs <- unique(c(all_repo_chain, gh_pkg_names))
final_verify_pkgs <- final_verify_pkgs[!is.na(final_verify_pkgs) & nzchar(final_verify_pkgs) & !(final_verify_pkgs %in% base_pkgs)]

pending_verify <- setdiff(final_verify_pkgs, verified_ok)
if (length(gh_pkg_names) > 0L) {
  pending_verify <- unique(c(pending_verify, intersect(final_verify_pkgs, unique(c(direct_repo_specs, gh_pkg_names)))))
}
still_missing <- character(0)
if (length(pending_verify) > 0L) {
  final_checks <- check_pkgs_batch(pending_verify)
  for (p in pending_verify) {
    chk <- final_checks[[p]]
    if (!isTRUE(chk$ok)) {
      cat(sprintf("VERIFY_ERR: %s -> %s\n", p, chk$err))
      still_missing <- c(still_missing, p)
    }
  }
}
if (length(still_missing) == 0) {
  cat("VERIFY_OK: all requested packages and dependency chain are ready\n")
  quit(status = 0, save = "no")
} else {
  cat(paste0("VERIFY_FAIL: packages still missing or broken: ", paste(still_missing, collapse = ", "), "\n"))
  quit(status = 1, save = "no")
}
"##;

fn build_r_install_script_with_index(
    pkgs: &[String],
    plan: &RRepoPlan,
    github_proxies: &[String],
    skip_repair: bool,
    prefetched_index_dirs: &HashMap<String, String>,
) -> String {
    let mut code = format!(
        "selected_cran <- {cran}\n\
         selected_bioc <- {bioc}\n\
         target_bioc_version <- {bioc_ver}\n\
         custom_bin_repos <- {custom_bin}\n\
         cran_bin_repos <- {cran_bin}\n\
         bioc_bin_repos <- {bioc_bin}\n\
         github_proxies <- {gh_px}\n\
         requested_specs <- {req_specs}\n\
         base_pkgs <- {base_pkgs}\n\
         skip_repair <- {skip_repair}\n\
         prefetched_index_dirs <- {prefetched_idx}\n",
        cran = r_string_literal(&plan.cran_source),
        bioc = r_string_literal(&plan.bioc_source),
        bioc_ver = r_string_literal(BIOCONDUCTOR_VERSION),
        custom_bin = r_vec_literal(&plan.custom_binaries),
        cran_bin = r_vec_literal(&plan.cran_binaries),
        bioc_bin = r_vec_literal(&plan.bioc_binaries),
        gh_px = r_vec_literal(github_proxies),
        req_specs = r_vec_literal(pkgs),
        base_pkgs = r_base_packages_r_literal(),
        skip_repair = if skip_repair { "TRUE" } else { "FALSE" },
        prefetched_idx = r_named_vec_literal(prefetched_index_dirs),
    );
    code.push_str(R_INSTALL_ENGINE_BODY);
    code
}

#[cfg_attr(not(test), allow(dead_code))]
fn build_r_install_script(
    pkgs: &[String],
    plan: &RRepoPlan,
    github_proxies: &[String],
    skip_repair: bool,
) -> String {
    let empty = HashMap::new();
    build_r_install_script_with_index(pkgs, plan, github_proxies, skip_repair, &empty)
}

fn diagnose_r_install_failure(lines: &[String], exit_code: i64) -> Option<Value> {
    if exit_code == 0 {
        return None;
    }
    let joined = lines.join("\n");
    let lower = joined.to_ascii_lowercase();
    let mut failed_pkgs: Vec<String> = Vec::new();
    let mut seen_pkgs: HashSet<String> = HashSet::new();
    for cap in RE_R_FAIL_PKG.captures_iter(&joined) {
        let p = cap[1].trim().to_string();
        if !p.is_empty() && seen_pkgs.insert(p.to_ascii_lowercase()) {
            failed_pkgs.push(p);
        }
    }
    let (code, summary_zh, summary_en, hint_zh, hint_en) = if exit_code == 137
        || lower.contains("killed")
        || lower.contains("oom-killer")
        || lower.contains("out of memory")
    {
        (
            "OOM_KILLED",
            "编译过程因容器内存不足被系统终止 (Exit 137)。",
            "Compilation was terminated due to insufficient memory (Exit 137).",
            "建议关闭其他占内存程序后重试，或适当增大 Docker/WSL2 内存上限。",
            "Close memory-heavy apps and retry, or increase the Docker/WSL2 memory limit.",
        )
    } else if lower.contains("cannot open shared object file")
        || lower.contains("undefined symbol")
        || lower.contains("unable to load shared object")
    {
        (
            "ABI_OR_SHARED_LIB_MISSING",
            "R 包依赖的底层系统动态库 (.so) 缺失或版本不兼容。",
            "A required system shared library (.so) is missing or incompatible.",
            "系统已尝试源码重编回退；若仍失败，说明当前容器基础镜像缺少该包所需的系统开发库。",
            "Source rebuild fallback failed because the current base image lacks a required system library.",
        )
    } else if lower.contains("no such file or directory")
        && (lower.contains("fatal error:") || lower.contains(".h:") || lower.contains("pkg-config"))
        || lower.contains("cannot find -l")
        || lower.contains("unable to locate lib")
    {
        (
            "SYSTEM_DEP_MISSING",
            "源码编译时缺少系统 C/C++ 头文件或开发库。",
            "System C/C++ headers or development libraries were missing during compilation.",
            "建议检查镜像源是否可用，或将依赖包名反馈给开发者以便预编译进二进制仓/基础镜像。",
            "Check mirror settings or report the package name so it can be prebuilt into the binary repository.",
        )
    } else if lower.contains("failed to download github archive")
        || lower.contains("github.com") && (lower.contains("timed out") || lower.contains("status was"))
    {
        (
            "GITHUB_FETCH_FAILED",
            "GitHub 源码包或 Remotes 依赖下载失败。",
            "Failed to download the GitHub archive or one of its Remotes dependencies.",
            "请检查网络连接后重试；若仓库分支名不是默认分支，请确认使用 owner/repo@branch 格式。",
            "Check your network connection and retry, or verify the repository ref using owner/repo@branch.",
        )
    } else if lower.contains("could not resolve host")
        || lower.contains("operation timed out")
        || lower.contains("timed out")
        || lower.contains("ssl connect error")
        || lower.contains("cannot open url")
    {
        (
            "NETWORK_ERROR",
            "连接镜像源或下载索引超时/网络中断。",
            "Network error or timeout while fetching package index or archives.",
            "请在上方 CRAN 镜像下拉框切换镜像源（如清华、中科大或自动）后重试。",
            "Switch the CRAN mirror above (e.g. Tuna, USTC, or Automatic) and retry.",
        )
    } else if lower.contains("is not available for this version of r")
        || (lower.contains("package") && lower.contains("is not available"))
    {
        (
            "PACKAGE_NOT_FOUND",
            "当前 CRAN/Bioconductor 镜像中未找到指定 R 包或对应 R 版本包。",
            "Requested package was not found in the active CRAN/Bioconductor repositories for this R version.",
            "若该包仅托管于 GitHub（如 monocle3），请使用 owner/repo 或 github::owner/repo 格式安装。",
            "If the package is hosted only on GitHub (such as monocle3), install it using owner/repo or github::owner/repo.",
        )
    } else if lower.contains("compilation failed for package")
        || lower.contains("non-zero exit status")
    {
        (
            "COMPILATION_FAILED",
            "部分 R 包在源码编译或加载验证阶段失败。",
            "One or more R packages failed during source compilation or load verification.",
            "可查看上方红色 ERR 日志定位具体失败包与编译报错信息。",
            "Inspect the red ERR lines above for the exact failing package and compiler diagnostics.",
        )
    } else {
        (
            "INSTALL_FAILED",
            "R 包安装未能通过最终验证。",
            "R package installation did not pass final verification.",
            "请查看上方日志尾部错误信息并重试。",
            "Check the error details at the end of the installation log and retry.",
        )
    };

    Some(json!({
        "code": code,
        "summary_zh": summary_zh,
        "summary_en": summary_en,
        "hint_zh": hint_zh,
        "hint_en": hint_en,
        "failed_packages": failed_pkgs,
    }))
}

fn prune_r_pkg_cache(cache_dir: &Path, max_bytes: u64) {
    if !cache_dir.is_dir() {
        return;
    }
    let idx_dir = cache_dir.join("index");
    if idx_dir.is_dir() {
        if let Ok(rd) = fs::read_dir(&idx_dir) {
            for ent in rd.flatten() {
                let p = ent.path();
                if let Ok(meta) = fs::metadata(&p) {
                    if let Ok(mtime) = meta.modified() {
                        if let Ok(age) = SystemTime::now().duration_since(mtime) {
                            if age > Duration::from_secs(2 * 3600) {
                                if meta.is_dir() {
                                    let _ = fs::remove_dir_all(&p);
                                } else {
                                    let _ = fs::remove_file(&p);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut stack = vec![cache_dir.to_path_buf()];
    let mut total_bytes: u64 = 0;
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_dir() {
                stack.push(p);
            } else if let Ok(meta) = fs::metadata(&p) {
                let len = meta.len();
                let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
                total_bytes = total_bytes.saturating_add(len);
                files.push((p, len, mtime));
            }
        }
    }
    if total_bytes <= max_bytes {
        return;
    }
    files.sort_by_key(|x| x.2);
    for (p, len, _) in files {
        if total_bytes <= max_bytes {
            break;
        }
        if fs::remove_file(&p).is_ok() {
            total_bytes = total_bytes.saturating_sub(len);
        }
    }
}

async fn execute_r_install_job(
    state: &Arc<AppState>,
    job_id: &str,
    sse_run_id: &str,
    pkgs: &[String],
    repo: &str,
    skip_repair: bool,
) {
    let image_id = match state.offline_r.ensure().await {
        Ok(id) => id,
        Err(e) => {
            state.log_journal.enqueue(sse_run_id, "R", &[format!("[ERROR] {}", e)], true);
            let mut u = Map::new();
            u.insert("status".into(), json!("failed"));
            u.insert("exit_code".into(), json!(-1));
            u.insert("error".into(), json!(e));
            update_r_install_job(state, job_id, u);
            return;
        }
    };

    state.log_journal.enqueue(
        sse_run_id,
        "R",
        &["[SYSTEM] Waiting for exclusive R package-library lock...".into()],
        false,
    );
    let Ok(_rw_guard) = state.r_package_rw_lock.write().await else {
        let mut u = Map::new();
        u.insert("status".into(), json!("failed"));
        u.insert("exit_code".into(), json!(-1));
        update_r_install_job(state, job_id, u);
        return;
    };
    state.log_journal.enqueue(
        sse_run_id,
        "R",
        &["[SYSTEM] Acquired exclusive R package-library lock; dependencies will be rechecked.".into()],
        false,
    );
    let mut run_u = Map::new();
    run_u.insert("status".into(), json!("running"));
    update_r_install_job(state, job_id, run_u);

    let raw_specs = parse_r_package_specs(pkgs);
    let resolved_specs = expand_bare_non_cran_specs(state, &raw_specs, Some(sse_run_id), None).await;
    let effective_pkgs: Vec<String> = resolved_specs.iter().map(RPackageSpec::canonical_spec).collect();
    let needs_gh = resolved_specs.iter().any(RPackageSpec::is_github);
    let (repo_plan, gh_proxies) = if needs_gh {
        tokio::join!(
            resolve_r_repo_plan(state, repo),
            probe_r_github_proxies(state)
        )
    } else {
        (resolve_r_repo_plan(state, repo).await, Vec::new())
    };
    let log_install_stage = |m: &str| {
        state.log_journal.enqueue(sse_run_id, "R", &[m.to_string()], false);
    };
    let (prefetched_idx, wsl_install_stage) = tokio::join!(
        prefetch_r_repo_indexes(state, &repo_plan, &effective_pkgs),
        state.wsl_rlibs_accel.prepare_install_stage(
            &state.podman_manager,
            &state.r_libs_dir,
            &log_install_stage,
        )
    );
    let r_code = build_r_install_script_with_index(
        &effective_pkgs,
        &repo_plan,
        &gh_proxies,
        skip_repair,
        &prefetched_idx,
    );
    let (script_host_path, script_mount, script_in_container) =
        match create_r_script_mount(&r_code, &format!("r_install_{}", job_id)) {
            Ok(v) => v,
            Err(e) => {
                let mut u = Map::new();
                u.insert("status".into(), json!("failed"));
                u.insert("exit_code".into(), json!(-2));
                u.insert("error".into(), json!(e));
                update_r_install_job(state, job_id, u);
                return;
            }
        };

    let r_libs_mount_src = wsl_install_stage
        .as_ref()
        .map(|s| s.mirror_dir.clone())
        .unwrap_or_else(|| state.r_libs_dir.to_string_lossy().into_owned());
    let mut mounts = vec![
        json!({
            "Type": "bind",
            "Source": r_libs_mount_src,
            "Target": "/r_libs",
            "ReadOnly": false,
        }),
        script_mount,
    ];
    if fs::create_dir_all(&state.r_pkg_cache_dir).is_ok() {
        mounts.push(json!({
            "Type": "bind",
            "Source": state.r_pkg_cache_dir.to_string_lossy().into_owned(),
            "Target": "/r_pkg_cache",
            "ReadOnly": false,
        }));
    }
    let mut envs_map: HashMap<String, String> = HashMap::new();
    for item in r_libs_env_list() {
        if let Some((k, v)) = item.split_once('=') {
            envs_map.insert(k.to_string(), v.to_string());
        }
    }
    envs_map.insert("ENABLE_INSTALL_COUNTING".into(), "no".into());
    envs_map.insert("CI".into(), "true".into());
    let scratch = state
        .wsl_rlibs_accel
        .prepare_container_scratch(
            &state.podman_manager,
            &format!("rpkg_{}", &Uuid::new_v4().simple().to_string()[..10]),
            &|m| state.sys_log(None, "R", m),
        )
        .await;
    if let Some(ref sp) = scratch {
        mounts.push(json!({
            "Type": "bind",
            "Source": sp,
            "Target": CONTAINER_SCRATCH_DIR,
            "ReadOnly": false,
        }));
        apply_scratch_env(&mut envs_map);
    }
    let env_vec: Vec<String> = envs_map.iter().map(|(k, v)| format!("{}={}", k, v)).collect();

    let client = state.podman_manager.engine_client();
    let has_deps = image_id == R_CUSTOM_IMAGE
        || state.offline_r.current_image_id().as_deref() == Some(image_id.as_str());
    let prefix = if has_deps { String::new() } else { r_system_deps_prefix() };
    let cmd_str = format!("{}stdbuf -oL -eL Rscript {}", prefix, script_in_container);
    let payload = json!({
        "Image": image_id,
        "Cmd": ["bash", "-c", cmd_str],
        "Env": env_vec,
        "User": "0",
        "HostConfig": {
            "Mounts": mounts,
            "LogConfig": { "Type": "json-file" },
        }
    });

    let mut exit_code: i64 = -1;
    let log_buf = Arc::new(Mutex::new(Vec::<String>::new()));
    if let Ok(cid) = client.create_container(None, payload, Duration::from_secs(30)).await {
        let stop = LogStreamStop::new();
        let cursor = Arc::new(Mutex::new(LogCursor::new()));
        let j_c = Arc::clone(&state.log_journal);
        let sse_l = sse_run_id.to_string();
        let lb_c = Arc::clone(&log_buf);
        let handle = spawn_container_log_stream_task(
            Arc::clone(state),
            client.clone(),
            cid.clone(),
            Arc::clone(&stop),
            Arc::clone(&cursor),
            move |line| {
                {
                    let mut g = lb_c.lock().unwrap();
                    if g.len() >= 250 {
                        g.remove(0);
                    }
                    g.push(line.to_string());
                }
                j_c.enqueue(&sse_l, "R", &[line.to_string()], false);
            },
        );
        if client.start_container(&cid).await.is_ok() {
            exit_code = robust_container_wait(state, &client, &cid, None)
                .await
                .unwrap_or(-1);
        }
        stop.trigger();
        let _ = tokio::time::timeout(Duration::from_secs(5), handle).await;
        let j_f = Arc::clone(&state.log_journal);
        let lb_f = Arc::clone(&log_buf);
        collect_final_logs(&client, &cid, &cursor, |line| {
            {
                let mut g = lb_f.lock().unwrap();
                if g.len() >= 250 {
                    g.remove(0);
                }
                g.push(line.to_string());
            }
            j_f.enqueue(sse_run_id, "R", &[line.to_string()], false);
        })
        .await;
        let _ = client.remove_container(&cid, true).await;
    }

    let _ = fs::remove_file(script_host_path);
    state
        .wsl_rlibs_accel
        .cleanup_container_scratch(&state.podman_manager, scratch.as_deref());

    if let Some(ref stage) = wsl_install_stage {
        if let Err(sync_err) = state
            .wsl_rlibs_accel
            .commit_install_stage(&state.podman_manager, &state.r_libs_dir, stage, &|m| {
                state.log_journal.enqueue(sse_run_id, "R", &[m.to_string()], false);
            })
            .await
        {
            let err_line = format!(
                "[ERROR] Failed to sync installed R packages from WSL ext4 to host: {}",
                sync_err
            );
            {
                let mut g = log_buf.lock().unwrap();
                g.push(err_line.clone());
            }
            state.log_journal.enqueue(sse_run_id, "R", &[err_line], false);
            if exit_code == 0 {
                exit_code = -3;
            }
        }
    }

    let collected_lines = log_buf.lock().unwrap().clone();
    let diagnosis = diagnose_r_install_failure(&collected_lines, exit_code);
    if let Some(ref diag) = diagnosis {
        let sum_en = diag.get("summary_en").and_then(Value::as_str).unwrap_or("");
        let hint_en = diag.get("hint_en").and_then(Value::as_str).unwrap_or("");
        if !sum_en.is_empty() {
            state.log_journal.enqueue(
                sse_run_id,
                "R",
                &[format!("[DIAGNOSIS] {} {}", sum_en, hint_en)],
                false,
            );
        }
    }

    state.log_journal.enqueue(
        sse_run_id,
        "R",
        &[format!("Process exited with code {}", exit_code)],
        true,
    );
    state.bump_r_libs_revision("install-job-finished").await;

    let cache_dir_bg = state.r_pkg_cache_dir.clone();
    tokio::task::spawn_blocking(move || prune_r_pkg_cache(&cache_dir_bg, R_PKG_CACHE_MAX_BYTES));

    let mut done_u = Map::new();
    done_u.insert("exit_code".into(), json!(exit_code));
    done_u.insert(
        "status".into(),
        json!(if exit_code == 0 { "done" } else { "failed" }),
    );
    if let Some(diag) = diagnosis {
        done_u.insert("diagnosis".into(), diag);
    }
    update_r_install_job(state, job_id, done_u);
}

#[derive(Deserialize)]
pub struct InstallStatusQuery {
    pub job_id: Option<String>,
    #[serde(rename = "afterSeq")]
    pub after_seq: Option<String>,
}

pub async fn r_install_status(
    State(state): State<Arc<AppState>>,
    Query(q): Query<InstallStatusQuery>,
) -> Response {
    let job_id = q.job_id.as_deref().unwrap_or("").trim();
    if job_id.is_empty() {
        return Json(json!({ "status": "error", "message": "unknown job_id" })).into_response();
    }
    let Some(job) = state.r_install_jobs.get(job_id) else {
        return Json(json!({ "status": "error", "message": "unknown job_id" })).into_response();
    };
    let job_state = job.get("status").and_then(Value::as_str).unwrap_or("pending");
    let run_id = job.get("sse_run_id").and_then(Value::as_str).unwrap_or("");
    let exit_code = job.get("exit_code").cloned().unwrap_or(Value::Null);
    let diagnosis = job.get("diagnosis").cloned().unwrap_or(Value::Null);

    let after = if let Some(ref raw) = q.after_seq {
        match raw.trim().parse::<i64>() {
            Ok(n) => n.max(0),
            Err(_) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "status": "error", "message": "Invalid log cursor" })),
                )
                    .into_response();
            }
        }
    } else {
        0
    };

    let latest = if !run_id.is_empty() {
        state.log_journal.latest(run_id)
    } else {
        0
    };

    if !run_id.is_empty() && q.after_seq.is_none() {
        // Complete log history for legacy callers
        let mut all_events = Vec::new();
        let mut cursor = 0i64;
        loop {
            let page = state.log_journal.read(run_id, cursor, 500, Some(latest), true);
            if page.is_empty() {
                break;
            }
            cursor = page.last().unwrap().seq;
            all_events.extend(page);
            if cursor >= latest {
                break;
            }
        }
        let log_lines: Vec<&str> = all_events.iter().map(|e| e.line.as_str()).collect();
        return Json(json!({
            "status": "success",
            "job_id": job_id,
            "state": job_state,
            "exit_code": exit_code,
            "run_id": run_id,
            "events": all_events,
            "log": log_lines,
            "nextSeq": latest,
            "has_more": false,
            "diagnosis": diagnosis,
        }))
        .into_response();
    }

    let events = if !run_id.is_empty() {
        state.log_journal.read(run_id, after, 500, Some(latest), true)
    } else {
        Vec::new()
    };
    let next_seq = events.last().map(|e| e.seq).unwrap_or(after);
    let log_lines: Vec<&str> = events.iter().map(|e| e.line.as_str()).collect();
    Json(json!({
        "status": "success",
        "job_id": job_id,
        "state": job_state,
        "exit_code": exit_code,
        "run_id": run_id,
        "events": events,
        "nextSeq": next_seq,
        "has_more": next_seq < latest,
        "log": log_lines,
        "diagnosis": diagnosis,
    }))
    .into_response()
}

pub async fn r_delete_packages(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let Ok(_rw_guard) = state.r_package_rw_lock.write().await else {
        return Json(json!({ "status": "error", "message": "Lock acquisition failed" }))
            .into_response();
    };
    let pkgs: Vec<String> = data
        .get("packages")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
        .unwrap_or_default();
    if pkgs.is_empty() {
        return Json(json!({ "status": "error", "message": "packages required" })).into_response();
    }

    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    for pkg in pkgs {
        let safe: String = pkg
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            .collect();
        if safe.is_empty() || safe != pkg || safe == "." || safe == ".." {
            failed.push(json!({ "package": pkg, "reason": "invalid name" }));
            continue;
        }
        let pkg_dir = state.r_libs_dir.join(&safe);
        if pkg_dir.is_dir() {
            match fs::remove_dir_all(&pkg_dir) {
                Ok(()) => deleted.push(safe),
                Err(e) => failed.push(json!({ "package": safe, "reason": e.to_string() })),
            }
        } else {
            let reason = if is_r_image_package(&safe) {
                "provided by base image"
            } else {
                "not found"
            };
            failed.push(json!({ "package": safe, "reason": reason }));
        }
    }

    if !deleted.is_empty() {
        state.bump_r_libs_revision("delete-packages").await;
        let mut pf = state.r_preflight_cache.lock().unwrap();
        if !pf.is_empty() {
            pf.clear();
            persist_preflight_cache(&state, &pf);
        }
    } else {
        let mut cache = state.r_packages_cache.lock().unwrap();
        cache.packages = None;
        cache.scanned = None;
    }

    Json(json!({
        "status": "success",
        "deleted": deleted,
        "failed": failed,
    }))
    .into_response()
}

// ---- /r/run-script ----

fn is_container_mount_path(path_val: &str) -> bool {
    let t = path_val.trim();
    matches!(t, "/workspace" | "/data" | "/scripts" | "/cache")
        || t.starts_with("/workspace/")
        || t.starts_with("/data/")
        || t.starts_with("/scripts/")
        || t.starts_with("/cache/")
}

fn resolve_r_container_inputs(
    cfg: &Value,
    params: &Map<String, Value>,
    out_dir: &Path,
    plugin_dir: &Path,
    cache_dir: Option<&Path>,
    uploaded_files: &[(String, String, Vec<u8>)],
) -> Result<(Map<String, Value>, Vec<Value>, Vec<(String, Vec<u8>)>), String> {
    let mut resolved = params.clone();
    let mut file_param_types: HashMap<String, String> = HashMap::new();
    let mut multi_file_ids: HashSet<String> = HashSet::new();
    if let Some(defs) = cfg.get("parameters").and_then(Value::as_array) {
        for p_def in defs {
            let pid = p_def.get("id").and_then(Value::as_str).unwrap_or("");
            let ptype = p_def.get("type").and_then(Value::as_str).unwrap_or("");
            if !pid.is_empty() && matches!(ptype, "file" | "directory") {
                file_param_types.insert(pid.to_string(), ptype.to_string());
                if ptype == "file"
                    && (p_def.get("multiple").and_then(Value::as_bool).unwrap_or(false)
                        || p_def.get("allow_multiple").and_then(Value::as_bool).unwrap_or(false))
                {
                    multi_file_ids.insert(pid.to_string());
                }
            }
        }
    }

    let norm_key = |p: &Path| -> String { resolve_real_path(p).to_string_lossy().to_ascii_lowercase() };
    let mut existing_mounts: HashMap<String, String> = HashMap::new();
    existing_mounts.insert(norm_key(out_dir), "/workspace".into());
    existing_mounts.insert(norm_key(plugin_dir), "/scripts".into());
    if let Some(cd) = cache_dir {
        existing_mounts.insert(norm_key(cd), "/cache".into());
    }

    let mut dir_mapping: HashMap<String, String> = HashMap::new();
    let mut extra_mounts: Vec<Value> = Vec::new();
    let mut mount_counter = 0usize;

    let mut map_host_path = |host_path: &str, expect_dir: bool| -> Result<String, String> {
        let abs = resolve_real_path(Path::new(host_path));
        if !abs.exists() {
            return Err(format!("输入文件不存在: {}", host_path));
        }
        if expect_dir || abs.is_dir() {
            let k = norm_key(&abs);
            if let Some(m) = existing_mounts.get(&k) {
                return Ok(m.clone());
            }
            if let Some(m) = dir_mapping.get(&k) {
                return Ok(m.clone());
            }
            let mp = format!("/data/mnt_{}", mount_counter);
            mount_counter += 1;
            dir_mapping.insert(k, mp.clone());
            extra_mounts.push(json!({
                "Type": "bind",
                "Source": abs.to_string_lossy().into_owned(),
                "Target": mp,
                "ReadOnly": true,
            }));
            return Ok(mp);
        }
        let parent = abs.parent().unwrap_or(&abs);
        let k = norm_key(parent);
        let mp = if let Some(m) = existing_mounts.get(&k) {
            m.clone()
        } else if let Some(m) = dir_mapping.get(&k) {
            m.clone()
        } else {
            let m = format!("/data/mnt_{}", mount_counter);
            mount_counter += 1;
            dir_mapping.insert(k, m.clone());
            extra_mounts.push(json!({
                "Type": "bind",
                "Source": parent.to_string_lossy().into_owned(),
                "Target": m,
                "ReadOnly": true,
            }));
            m
        };
        let bname = abs.file_name().and_then(|s| s.to_str()).unwrap_or("file");
        Ok(format!("{}/{}", mp, bname))
    };

    let mut pending_uploads: Vec<(String, Vec<u8>)> = Vec::new();
    let mut uploaded_by_key: HashMap<String, Vec<(String, Vec<u8>)>> = HashMap::new();
    for (k, fname, bytes) in uploaded_files {
        uploaded_by_key
            .entry(k.clone())
            .or_default()
            .push((fname.clone(), bytes.clone()));
    }

    let mut uploaded_keys = HashSet::new();
    let mut first_mapped_file: Option<String> = None;

    for (key, list) in uploaded_by_key {
        if list.is_empty() {
            continue;
        }
        uploaded_keys.insert(key.clone());
        if multi_file_ids.contains(&key) && list.len() > 1 {
            let mut paths = Vec::new();
            for (fname, bytes) in list {
                let safe_name = Path::new(&fname)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_string();
                if safe_name.is_empty() {
                    continue;
                }
                pending_uploads.push((safe_name.clone(), bytes));
                paths.push(format!("/workspace/{}", safe_name));
            }
            if !paths.is_empty() {
                if first_mapped_file.is_none() {
                    first_mapped_file = Some(paths[0].clone());
                }
                resolved.insert(key, Value::String(paths.join(",")));
            }
        } else {
            let (fname, bytes) = list.into_iter().next().unwrap();
            let safe_name = Path::new(&fname)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            if !safe_name.is_empty() {
                pending_uploads.push((safe_name.clone(), bytes));
                let cpath = format!("/workspace/{}", safe_name);
                if first_mapped_file.is_none() {
                    first_mapped_file = Some(cpath.clone());
                }
                resolved.insert(key, Value::String(cpath));
            }
        }
    }

    let keys: Vec<String> = resolved.keys().cloned().collect();
    for pid in keys {
        if uploaded_keys.contains(&pid) {
            continue;
        }
        let Some(ptype) = file_param_types.get(&pid) else {
            continue;
        };
        let expect_dir = ptype == "directory";
        let Some(raw_val) = resolved.get(&pid).cloned() else {
            continue;
        };
        match raw_val {
            Value::Array(arr) => {
                let mut mapped = Vec::new();
                for item in arr {
                    let s = item.as_str().unwrap_or("").trim().to_string();
                    if s.is_empty() {
                        continue;
                    }
                    if is_container_mount_path(&s) {
                        mapped.push(s);
                    } else if Path::new(&s).is_absolute() {
                        mapped.push(map_host_path(&s, expect_dir)?);
                    } else {
                        mapped.push(s);
                    }
                }
                if first_mapped_file.is_none() && !mapped.is_empty() {
                    first_mapped_file = Some(mapped[0].clone());
                }
                resolved.insert(pid, Value::String(mapped.join(",")));
            }
            Value::String(raw_s) => {
                let text = raw_s.trim();
                if text.is_empty() || is_container_mount_path(text) {
                    if !text.is_empty() && first_mapped_file.is_none() {
                        first_mapped_file = Some(text.to_string());
                    }
                    continue;
                }
                let p = Path::new(text);
                if p.is_absolute() && p.exists() {
                    let c_path = map_host_path(text, expect_dir)?;
                    if first_mapped_file.is_none() {
                        first_mapped_file = Some(c_path.clone());
                    }
                    resolved.insert(pid, Value::String(c_path));
                } else if text.contains(',') {
                    let mut mapped = Vec::new();
                    for part in text.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                        if is_container_mount_path(part) {
                            mapped.push(part.to_string());
                        } else if Path::new(part).is_absolute() {
                            mapped.push(map_host_path(part, expect_dir)?);
                        } else {
                            mapped.push(part.to_string());
                        }
                    }
                    if !mapped.is_empty() {
                        if first_mapped_file.is_none() {
                            first_mapped_file = Some(mapped[0].clone());
                        }
                        resolved.insert(pid, Value::String(mapped.join(",")));
                    }
                } else if p.is_absolute() {
                    map_host_path(text, expect_dir)?;
                }
            }
            _ => {}
        }
    }

    if let Some(first) = first_mapped_file {
        resolved
            .entry("datafile".to_string())
            .or_insert_with(|| Value::String(first));
    }
    if resolved
        .get("outDir")
        .and_then(Value::as_str)
        .unwrap_or("")
        .is_empty()
    {
        resolved.insert("outDir".into(), Value::String("/workspace".into()));
    }
    Ok((resolved, extra_mounts, pending_uploads))
}

#[allow(clippy::too_many_arguments)]
async fn run_rscript_docker(
    state: &Arc<AppState>,
    script_path: &Path,
    params: Map<String, Value>,
    planned_out_dir: &Path,
    plugin_dir: &Path,
    extra_mounts: &[Value],
    required_packages: &[String],
    cache_dir: Option<&Path>,
    run_id: &str,
    plugin_id: &str,
    pending_uploads: &[(String, Vec<u8>)],
    output_exist_ok: bool,
    out_dir_out: &mut Option<PathBuf>,
    saved_files_out: &mut Vec<String>,
) -> Value {
    if state.is_run_cancelled(run_id) {
        return json!({
            "status": "cancelled",
            "cancelled": true,
            "exit_code": -1,
            "message": "任务已停止",
            "log": [],
        });
    }
    if !state.podman_manager.is_engine_ready().await {
        return json!({ "status": "error", "message": "Docker is not running" });
    }
    let client = state.podman_manager.engine_client();
    let image_id = match state.offline_r.ensure().await {
        Ok(id) => id,
        Err(e) => {
            return json!({
                "status": "error",
                "message": format!("Failed to prepare pinned R Docker image: {}", e)
            });
        }
    };

    let rel_script = script_path
        .strip_prefix(plugin_dir)
        .map(|p| slash_path(p))
        .unwrap_or_else(|_| {
            script_path
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "script.R".into())
        });
    let container_script = format!("/scripts/{}", rel_script);

    let mut mounts = vec![
        json!({
            "Type": "bind",
            "Source": state.r_libs_dir.to_string_lossy().into_owned(),
            "Target": "/r_libs",
            "ReadOnly": false,
        }),
        json!({
            "Type": "bind",
            "Source": plugin_dir.to_string_lossy().into_owned(),
            "Target": "/scripts",
            "ReadOnly": true,
        }),
    ];
    if let Some(cd) = cache_dir {
        let _ = fs::create_dir_all(cd);
        mounts.push(json!({
            "Type": "bind",
            "Source": cd.to_string_lossy().into_owned(),
            "Target": "/cache",
            "ReadOnly": false,
        }));
    }
    mounts.extend(extra_mounts.iter().cloned());

    // Pre-flight declared packages check & repair (+ implicit svglite SVG device)
    let declared_specs: Vec<RPackageSpec> = parse_r_package_specs(required_packages)
        .into_iter()
        .filter(|s| !s.is_image_package())
        .collect();
    let declared_pkgs: Vec<String> = declared_specs
        .iter()
        .map(RPackageSpec::canonical_spec)
        .collect();
    let svglite_declared = declared_specs
        .iter()
        .any(|s| s.canonical_spec().eq_ignore_ascii_case("svglite"));
    let mut safe_specs = declared_specs;
    if !svglite_declared {
        safe_specs.push(RPackageSpec::Standard("svglite".to_string()));
    }
    let safe_pkgs: Vec<String> = safe_specs.iter().map(RPackageSpec::canonical_spec).collect();
    if !safe_pkgs.is_empty() {
        let cache_key = safe_pkgs.join("|");
        let cached_hit = state.r_preflight_cache.lock().unwrap().contains_key(&cache_key);
        let (host_ready, host_missing, chain) = host_r_dependency_status(state, &safe_pkgs);
        if cached_hit && host_ready {
            state.sys_log(
                Some(run_id),
                "R",
                &format!(
                    "[R-DOCKER] Pre-flight cache hit and host dependency chain is intact ({} packages), skipping pre-flight",
                    chain.len()
                ),
            );
        } else if host_ready {
            state.sys_log(
                Some(run_id),
                "R",
                &format!(
                    "[R-DOCKER] Host dependency chain already ready ({} packages), skipping pre-flight",
                    chain.len()
                ),
            );
            let mut pf = state.r_preflight_cache.lock().unwrap();
            pf.insert(cache_key, SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0));
            persist_preflight_cache(state, &pf);
        } else {
            state.sys_log(
                Some(run_id),
                "R",
                &format!(
                    "[R-DOCKER] Pre-flight repair required, package chain missing on host: {}",
                    host_missing.join(", ")
                ),
            );
            {
                let mut pf = state.r_preflight_cache.lock().unwrap();
                if pf.remove(&cache_key).is_some() {
                    persist_preflight_cache(state, &pf);
                }
            }
            let repo_mode = state.r_runtime_repo.read().unwrap().clone();
            let resolved_specs = expand_bare_non_cran_specs(state, &safe_specs, None, Some(run_id)).await;
            let resolved_pkgs: Vec<String> = resolved_specs.iter().map(RPackageSpec::canonical_spec).collect();
            let needs_gh = resolved_specs.iter().any(RPackageSpec::is_github);
            let (repo_plan, gh_proxies) = if needs_gh {
                tokio::join!(
                    resolve_r_repo_plan(state, &repo_mode),
                    probe_r_github_proxies(state)
                )
            } else {
                (resolve_r_repo_plan(state, &repo_mode).await, Vec::new())
            };

            state.sys_log(
                Some(run_id),
                "R",
                "[R-DOCKER] Waiting for exclusive package-library lock before dependency repair...",
            );
            let Ok(_rw_guard) = state.r_package_rw_lock.write().await else {
                return json!({ "status": "error", "message": "Failed to lock R library" });
            };
            let log_pf_stage = |m: &str| state.sys_log(Some(run_id), "R", m);
            let (pf_prefetched_idx, pf_wsl_stage) = tokio::join!(
                prefetch_r_repo_indexes(state, &repo_plan, &resolved_pkgs),
                state.wsl_rlibs_accel.prepare_install_stage(
                    &state.podman_manager,
                    &state.r_libs_dir,
                    &log_pf_stage,
                )
            );
            let preflight_code = build_r_install_script_with_index(
                &resolved_pkgs,
                &repo_plan,
                &gh_proxies,
                true,
                &pf_prefetched_idx,
            );
            let Ok((pf_script_host, pf_mount, pf_script_in_cont)) =
                create_r_script_mount(&preflight_code, &format!("r_preflight_{}", safe_pkgs.len()))
            else {
                return json!({ "status": "error", "message": "Failed to stage preflight R script" });
            };

            let mut pf_mounts = mounts.clone();
            if let Some(ref stage) = pf_wsl_stage {
                for m in &mut pf_mounts {
                    if m.get("Target").and_then(Value::as_str) == Some("/r_libs") {
                        m["Source"] = json!(stage.mirror_dir);
                    }
                }
            }
            pf_mounts.push(pf_mount);
            if fs::create_dir_all(&state.r_pkg_cache_dir).is_ok() {
                pf_mounts.push(json!({
                    "Type": "bind",
                    "Source": state.r_pkg_cache_dir.to_string_lossy().into_owned(),
                    "Target": "/r_pkg_cache",
                    "ReadOnly": false,
                }));
            }
            let mut pf_env_map: HashMap<String, String> = HashMap::new();
            for item in r_libs_env_list() {
                if let Some((k, v)) = item.split_once('=') {
                    pf_env_map.insert(k.to_string(), v.to_string());
                }
            }
            pf_env_map.insert("ENABLE_INSTALL_COUNTING".into(), "no".into());
            pf_env_map.insert("CI".into(), "true".into());
            let pf_scratch = state
                .wsl_rlibs_accel
                .prepare_container_scratch(
                    &state.podman_manager,
                    &format!("rpf_{}", &Uuid::new_v4().simple().to_string()[..10]),
                    &|m| state.sys_log(Some(run_id), "R", m),
                )
                .await;
            if let Some(ref sp) = pf_scratch {
                pf_mounts.push(json!({
                    "Type": "bind",
                    "Source": sp,
                    "Target": CONTAINER_SCRATCH_DIR,
                    "ReadOnly": false,
                }));
                apply_scratch_env(&mut pf_env_map);
            }
            let pf_env_vec: Vec<String> = pf_env_map
                .iter()
                .map(|(k, v)| format!("{}={}", k, v))
                .collect();

            let has_deps = image_id == R_CUSTOM_IMAGE
                || state.offline_r.current_image_id().as_deref() == Some(image_id.as_str());
            let prefix = if has_deps { String::new() } else { r_system_deps_prefix() };
            let pf_cmd = format!(
                "{}stdbuf -oL -eL Rscript {}",
                prefix,
                posix_shlex_quote(&pf_script_in_cont)
            );
            let pf_payload = json!({
                "Image": image_id,
                "Cmd": ["bash", "-c", pf_cmd],
                "Env": pf_env_vec,
                "User": "0",
                "Labels": {
                    "primigenius.plugin_id": plugin_id,
                    "primigenius.run_id": run_id,
                },
                "HostConfig": {
                    "Mounts": pf_mounts,
                    "LogConfig": { "Type": "json-file" },
                }
            });
            let mut pf_exit = -1i64;
            let mut pf_err: Option<String> = None;
            let pf_log_buf = Arc::new(Mutex::new(Vec::<String>::new()));
            match client.create_container(None, pf_payload, Duration::from_secs(30)).await {
                Ok(pf_cid) => {
                    state
                        .running_containers
                        .write()
                        .unwrap()
                        .insert(run_id.to_string(), pf_cid.clone());
                    if state.is_run_cancelled(run_id) {
                        let _ = client.kill_container(&pf_cid).await;
                        let _ = client.remove_container(&pf_cid, true).await;
                        let _ = fs::remove_file(&pf_script_host);
                        state
                            .wsl_rlibs_accel
                            .cleanup_container_scratch(&state.podman_manager, pf_scratch.as_deref());
                        return json!({ "status": "cancelled", "cancelled": true, "exit_code": -1, "message": "任务已停止", "log": [] });
                    }
                    let stop = LogStreamStop::new();
                    let cursor = Arc::new(Mutex::new(LogCursor::new()));
                    let st_l = Arc::clone(state);
                    let rid_l = run_id.to_string();
                    let lb_l = Arc::clone(&pf_log_buf);
                    let h = spawn_container_log_stream_task(
                        Arc::clone(state),
                        client.clone(),
                        pf_cid.clone(),
                        Arc::clone(&stop),
                        Arc::clone(&cursor),
                        move |line| {
                            {
                                let mut g = lb_l.lock().unwrap();
                                if g.len() >= 250 {
                                    g.remove(0);
                                }
                                g.push(line.to_string());
                            }
                            st_l.sys_log(Some(&rid_l), "R", line);
                        },
                    );
                    if client.start_container(&pf_cid).await.is_ok() {
                        pf_exit = robust_container_wait(state, &client, &pf_cid, None)
                            .await
                            .unwrap_or(-1);
                    }
                    stop.trigger();
                    let _ = tokio::time::timeout(Duration::from_secs(5), h).await;
                    let st_f = Arc::clone(state);
                    let lb_f = Arc::clone(&pf_log_buf);
                    collect_final_logs(&client, &pf_cid, &cursor, |line| {
                        {
                            let mut g = lb_f.lock().unwrap();
                            if g.len() >= 250 {
                                g.remove(0);
                            }
                            g.push(line.to_string());
                        }
                        st_f.sys_log(Some(run_id), "R", line);
                    })
                    .await;
                    {
                        let mut rc = state.running_containers.write().unwrap();
                        if rc.get(run_id).map(String::as_str) == Some(pf_cid.as_str()) {
                            rc.remove(run_id);
                        }
                    }
                    let _ = client.remove_container(&pf_cid, true).await;
                    if state.is_run_cancelled(run_id) {
                        let _ = fs::remove_file(&pf_script_host);
                        state
                            .wsl_rlibs_accel
                            .cleanup_container_scratch(&state.podman_manager, pf_scratch.as_deref());
                        return json!({ "status": "cancelled", "cancelled": true, "exit_code": -1, "message": "任务已停止", "log": [] });
                    }
                    if pf_exit != 0 {
                        let collected = pf_log_buf.lock().unwrap().clone();
                        let diag_suffix = diagnose_r_install_failure(&collected, pf_exit)
                            .and_then(|d| {
                                d.get("summary_zh")
                                    .and_then(Value::as_str)
                                    .map(|s| format!(" — {}", s))
                            })
                            .unwrap_or_default();
                        pf_err = Some(format!(
                            "R package pre-flight repair failed with exit code {}{}",
                            pf_exit, diag_suffix
                        ));
                    }
                }
                Err(e) => pf_err = Some(format!("R package pre-flight failed: {}", e)),
            }
            let _ = fs::remove_file(&pf_script_host);
            state
                .wsl_rlibs_accel
                .cleanup_container_scratch(&state.podman_manager, pf_scratch.as_deref());
            if let Some(ref stage) = pf_wsl_stage {
                if let Err(sync_err) = state
                    .wsl_rlibs_accel
                    .commit_install_stage(
                        &state.podman_manager,
                        &state.r_libs_dir,
                        stage,
                        &|m| state.sys_log(Some(run_id), "R", m),
                    )
                    .await
                {
                    let msg = format!(
                        "Failed to sync pre-flight R packages from WSL ext4 to host: {}",
                        sync_err
                    );
                    state.sys_log(Some(run_id), "R", &format!("[ERROR] {}", msg));
                    if pf_err.is_none() {
                        pf_err = Some(msg);
                    }
                }
            }
            let cache_dir_bg = state.r_pkg_cache_dir.clone();
            tokio::task::spawn_blocking(move || {
                prune_r_pkg_cache(&cache_dir_bg, R_PKG_CACHE_MAX_BYTES)
            });
            if let Some(err) = pf_err {
                state.bump_r_libs_revision("r-preflight-partial-install").await;
                let declared_ok = !svglite_declared
                    && (declared_pkgs.is_empty()
                        || host_r_dependency_status(state, &declared_pkgs).0);
                if declared_ok {
                    state.sys_log(
                        Some(run_id),
                        "R",
                        &format!(
                            "[R-DOCKER] Optional svglite pre-flight install failed ({}); continuing with native SVG device",
                            err
                        ),
                    );
                } else {
                    return json!({ "status": "error", "message": err });
                }
            } else {
                state.bump_r_libs_revision("r-preflight-installed-missing").await;
                let mut pf = state.r_preflight_cache.lock().unwrap();
                pf.insert(
                    cache_key,
                    SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_secs_f64())
                        .unwrap_or(0.0),
                );
                persist_preflight_cache(state, &pf);
            }
        }
    }

    let r_svg_override = concat!(
        "local({",
        "orig_svg<-grDevices::svg;",
        "orig_cairo<-tryCatch(get(\"cairo_svg\",envir=asNamespace(\"grDevices\")),error=function(e)orig_svg);",
        "warned<-FALSE;",
        "make_svg<-function(orig_fn){function(filename=\"Rplot.svg\",width=7,height=7,...){",
        "if(requireNamespace(\"svglite\",quietly=TRUE)){",
        "da<-list(...);a<-list(file=filename,width=width,height=height);",
        "for(nm in names(da))if(nm%in%c(\"bg\",\"pointsize\",\"standalone\",\"fix_text_size\",\"scaling\"))a[[nm]]<-da[[nm]];",
        "do.call(svglite::svglite,a)",
        "}else{",
        "if(!warned){warned<<-TRUE;cat(\"[PrimiGenius] svglite could not be loaded; using the native SVG device (text may be glyph outlines, not editable text)\\n\")};",
        "orig_fn(filename=filename,width=width,height=height,...)",
        "}}};",
        "psvg<-make_svg(orig_svg);pcairo<-make_svg(orig_cairo);",
        "assign(\"svg\",psvg,envir=globalenv());assign(\"cairo_svg\",pcairo,envir=globalenv());",
        "tryCatch({ns<-asNamespace(\"grDevices\");unlockBinding(\"svg\",ns);assign(\"svg\",psvg,envir=ns);invisible(lockBinding(\"svg\",ns))},error=function(e){});",
        "tryCatch({ns<-asNamespace(\"grDevices\");unlockBinding(\"cairo_svg\",ns);assign(\"cairo_svg\",pcairo,envir=ns);invisible(lockBinding(\"cairo_svg\",ns))},error=function(e){})",
        "});"
    );
    let r_bootstrap = format!(
        "cat(\"[R-DOCKER] R started; loading graphics support and plugin packages...\\n\");invisible({{{}}});args<-commandArgs(trailingOnly=TRUE);invisible(sys.source(\"{}\",envir=globalenv()))",
        r_svg_override, container_script
    );

    let has_deps = image_id == R_CUSTOM_IMAGE
        || state.offline_r.current_image_id().as_deref() == Some(image_id.as_str());
    let deps_prefix = if has_deps { String::new() } else { r_system_deps_prefix() };

    let script_mutates_library = fs::read_to_string(script_path)
        .ok()
        .map(|txt| RE_R_INSTALL_MUTATE.is_match(&txt))
        .unwrap_or(false);

    let _read_guard;
    let _write_guard;
    if script_mutates_library {
        let Ok(g) = state.r_package_rw_lock.write().await else {
            return json!({ "status": "error", "message": "Lock failed" });
        };
        _write_guard = Some(g);
        _read_guard = None;
    } else {
        let Ok(g) = state.r_package_rw_lock.read().await else {
            return json!({ "status": "error", "message": "Lock failed" });
        };
        _read_guard = Some(g);
        _write_guard = None;
    }

    let mut analysis_mounts = mounts.clone();
    let mut env_map: HashMap<String, String> = HashMap::new();
    for item in r_libs_env_list() {
        if let Some((k, v)) = item.split_once('=') {
            env_map.insert(k.to_string(), v.to_string());
        }
    }

    if !script_mutates_library {
        let st_log = Arc::clone(&state.log_journal);
        let (r_libs_src, r_libs_ro) = state
            .wsl_rlibs_accel
            .resolve_read_mount(
                &state.podman_manager,
                &state.r_libs_dir,
                Arc::new(move |msg| {
                    st_log.enqueue("__system__", "R", &[msg.to_string()], false);
                }),
            )
            .await;
        for m in &mut analysis_mounts {
            if m.get("Target").and_then(Value::as_str) == Some("/r_libs") {
                *m = json!({
                    "Type": "bind",
                    "Source": r_libs_src,
                    "Target": "/r_libs",
                    "ReadOnly": r_libs_ro,
                });
            }
        }
    }

    if state.is_run_cancelled(run_id) {
        return json!({ "status": "cancelled", "cancelled": true, "exit_code": -1, "message": "任务已停止", "log": [] });
    }
    let r_scratch = state
        .wsl_rlibs_accel
        .prepare_container_scratch(
            &state.podman_manager,
            &format!("r_{}", &Uuid::new_v4().simple().to_string()[..10]),
            &|m| state.sys_log(Some(run_id), "R", m),
        )
        .await;
    if let Some(ref sp) = r_scratch {
        analysis_mounts.push(json!({
            "Type": "bind",
            "Source": sp,
            "Target": CONTAINER_SCRATCH_DIR,
            "ReadOnly": false,
        }));
        apply_scratch_env(&mut env_map);
    }
    if state.is_run_cancelled(run_id) {
        state.wsl_rlibs_accel.cleanup_container_scratch(&state.podman_manager, r_scratch.as_deref());
        return json!({ "status": "cancelled", "cancelled": true, "exit_code": -1, "message": "任务已停止", "log": [] });
    }

    let prepared_dir = match prepare_analysis_output(state, planned_out_dir, output_exist_ok) {
        Ok(d) => d,
        Err(e) => {
            state.wsl_rlibs_accel.cleanup_container_scratch(&state.podman_manager, r_scratch.as_deref());
            return json!({ "status": "error", "message": e });
        }
    };
    *out_dir_out = Some(prepared_dir.clone());
    for (fname, bytes) in pending_uploads {
        saved_files_out.push(fname.clone());
        let _ = fs::write(prepared_dir.join(fname), bytes);
    }
    analysis_mounts.push(json!({
        "Type": "bind",
        "Source": prepared_dir.to_string_lossy().into_owned(),
        "Target": "/workspace",
        "ReadOnly": false,
    }));

    let mut temp_param_files = Vec::new();
    let mut cmd_parts = vec![
        "Rscript".to_string(),
        "-e".to_string(),
        r_bootstrap,
    ];
    let keys: Vec<String> = params.keys().cloned().collect();
    for k in keys {
        let v_str = match params.get(&k) {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(Value::Bool(b)) => if *b { "True".into() } else { "False".into() },
            Some(other) => other.to_string(),
        };
        let mut final_val = v_str.clone();
        if v_str.contains('\n') && v_str.len() > 10 {
            let tmp_name = format!(".primigenius_input_{}.csv", k);
            let tmp_path = prepared_dir.join(&tmp_name);
            if fs::write(&tmp_path, &v_str).is_ok() {
                temp_param_files.push(tmp_path);
                final_val = format!("/workspace/{}", tmp_name);
                state.sys_log(
                    Some(run_id),
                    "R",
                    &format!(
                        "[R-DOCKER] Wrote multi-line param \"{}\" to temp file ({} chars)",
                        k,
                        v_str.len()
                    ),
                );
            }
        }
        cmd_parts.push(format!("{}={}", k, final_val));
    }

    let bash_cmd = format!(
        "{}{}",
        deps_prefix,
        cmd_parts
            .iter()
            .map(|p| posix_shlex_quote(p))
            .collect::<Vec<_>>()
            .join(" ")
    );
    state.sys_log(
        Some(run_id),
        "R",
        &format!("[R-DOCKER] Running with svglite override: {}", container_script),
    );

    let env_vec: Vec<String> = env_map.iter().map(|(k, v)| format!("{}={}", k, v)).collect();
    let payload = json!({
        "Image": image_id,
        "Cmd": ["bash", "-c", bash_cmd],
        "Env": env_vec,
        "WorkingDir": "/workspace",
        "User": "0",
        "Labels": {
            "primigenius.plugin_id": plugin_id,
            "primigenius.run_id": run_id,
        },
        "HostConfig": {
            "Mounts": analysis_mounts,
            "LogConfig": { "Type": "json-file" },
        }
    });

    let out_lines_arc = Arc::new(Mutex::new(Vec::<String>::new()));
    let has_success_marker = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut exit_code: i64 = -1;

    let out_lines: Vec<String> = match client.create_container(None, payload, Duration::from_secs(30)).await {
        Ok(cid) => {
            state
                .running_containers
                .write()
                .unwrap()
                .insert(run_id.to_string(), cid.clone());
            if state.is_run_cancelled(run_id) {
                let _ = client.kill_container(&cid).await;
                let _ = client.remove_container(&cid, true).await;
                state.wsl_rlibs_accel.cleanup_container_scratch(&state.podman_manager, r_scratch.as_deref());
                for tp in temp_param_files {
                    let _ = fs::remove_file(tp);
                }
                return json!({ "status": "cancelled", "cancelled": true, "exit_code": -1, "message": "任务已停止", "log": [] });
            }

            let stop = LogStreamStop::new();
            let cursor = Arc::new(Mutex::new(LogCursor::new()));
            let st_l = Arc::clone(state);
            let rid_l = run_id.to_string();
            let ol_l = Arc::clone(&out_lines_arc);
            let sm_l = Arc::clone(&has_success_marker);
            let handle = spawn_container_log_stream_task(
                Arc::clone(state),
                client.clone(),
                cid.clone(),
                Arc::clone(&stop),
                Arc::clone(&cursor),
                move |line| {
                    if line.contains("[SUCCESS]") {
                        sm_l.store(true, Ordering::SeqCst);
                    }
                    {
                        let mut g = ol_l.lock().unwrap();
                        if g.len() >= 500 {
                            g.remove(0);
                        }
                        g.push(line.to_string());
                    }
                    st_l.sys_log(Some(&rid_l), "R", line);
                },
            );

            if client.start_container(&cid).await.is_ok() {
                exit_code = robust_container_wait(state, &client, &cid, None)
                    .await
                    .unwrap_or(-1);
            }
            stop.trigger();
            let _ = tokio::time::timeout(Duration::from_secs(5), handle).await;
            let st_f = Arc::clone(state);
            let ol_f = Arc::clone(&out_lines_arc);
            let sm_f = Arc::clone(&has_success_marker);
            collect_final_logs(&client, &cid, &cursor, |line| {
                if line.contains("[SUCCESS]") {
                    sm_f.store(true, Ordering::SeqCst);
                }
                {
                    let mut g = ol_f.lock().unwrap();
                    if g.len() >= 500 {
                        g.remove(0);
                    }
                    g.push(line.to_string());
                }
                st_f.sys_log(Some(run_id), "R", line);
            })
            .await;

            if exit_code != 0
                && has_success_marker.load(Ordering::SeqCst)
                && !state.is_run_cancelled(run_id)
            {
                state.sys_log(
                    Some(run_id),
                    "R",
                    &format!(
                        "[R-DOCKER] Exit code {} but [SUCCESS] marker found in logs, treating as success",
                        exit_code
                    ),
                );
                exit_code = 0;
            }

            {
                let mut rc = state.running_containers.write().unwrap();
                if rc.get(run_id).map(String::as_str) == Some(cid.as_str()) {
                    rc.remove(run_id);
                }
            }
            let st_bg = Arc::clone(state);
            let cid_bg = cid;
            let scratch_bg = r_scratch.clone();
            tokio::spawn(async move {
                let c = st_bg.podman_manager.engine_client();
                let _ = c.remove_container(&cid_bg, true).await;
                st_bg
                    .wsl_rlibs_accel
                    .cleanup_container_scratch(&st_bg.podman_manager, scratch_bg.as_deref());
            });
            out_lines_arc.lock().unwrap().clone()
        }
        Err(e) => {
            state.wsl_rlibs_accel.cleanup_container_scratch(&state.podman_manager, r_scratch.as_deref());
            for tp in temp_param_files {
                let _ = fs::remove_file(tp);
            }
            return json!({ "status": "error", "message": e });
        }
    };

    for tp in temp_param_files {
        let _ = fs::remove_file(tp);
    }

    if state.is_run_cancelled(run_id) {
        return json!({
            "status": "cancelled",
            "cancelled": true,
            "exit_code": exit_code,
            "message": "任务已停止",
            "log": out_lines,
        });
    }
    json!({
        "status": if exit_code == 0 { "success" } else { "failed" },
        "exit_code": exit_code,
        "log": out_lines,
    })
}

pub async fn r_run_script(
    State(state): State<Arc<AppState>>,
    req: Request<Body>,
) -> Response {
    let content_type = req
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    let mut raw_run_id: Option<String> = None;
    let mut plugin_id: Option<String> = None;
    let mut script: Option<String> = None;
    let mut requested_out_dir: Option<String> = None;
    let mut output_context: Option<String> = None;
    let mut params_map = Map::new();
    let mut uploaded_files: Vec<(String, String, Vec<u8>)> = Vec::new();

    if content_type.contains("multipart/form-data") {
        use axum::extract::FromRequest;
        if let Ok(mut mp) = Multipart::from_request(req, &state).await {
            while let Ok(Some(field)) = mp.next_field().await {
                let name = field.name().unwrap_or("").to_string();
                if let Some(fname) = field.file_name().map(ToString::to_string) {
                    if let Ok(bytes) = field.bytes().await {
                        uploaded_files.push((name, fname, bytes.to_vec()));
                    }
                } else if let Ok(txt) = field.text().await {
                    match name.as_str() {
                        "clientRunId" => raw_run_id = Some(txt),
                        "pluginId" => plugin_id = Some(txt),
                        "script" => script = Some(txt),
                        "outDir" => requested_out_dir = Some(txt),
                        "outputContext" => output_context = Some(txt),
                        "params" => {
                            if let Ok(Value::Object(m)) = serde_json::from_str::<Value>(&txt) {
                                params_map = m;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    } else {
        let bytes = axum::body::to_bytes(req.into_body(), 64 * 1024 * 1024)
            .await
            .unwrap_or_default();
        if let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&bytes) {
            raw_run_id = obj.get("clientRunId").and_then(Value::as_str).map(ToString::to_string);
            plugin_id = obj.get("pluginId").and_then(Value::as_str).map(ToString::to_string);
            script = obj.get("script").and_then(Value::as_str).map(ToString::to_string);
            requested_out_dir = obj.get("outDir").and_then(Value::as_str).map(ToString::to_string);
            output_context = obj.get("outputContext").and_then(Value::as_str).map(ToString::to_string);
            if let Some(rp) = obj.get("params") {
                if let Some(m) = rp.as_object() {
                    params_map = m.clone();
                } else if let Some(s) = rp.as_str() {
                    if let Ok(Value::Object(m)) = serde_json::from_str::<Value>(s) {
                        params_map = m;
                    }
                }
            }
        }
    }

    let effective_run_id = raw_run_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("run-{}", Uuid::new_v4().simple()));

    state.active_analysis_requests.fetch_add(1, Ordering::SeqCst);
    state.register_active_run(&effective_run_id);

    let mut out_dir_used: Option<PathBuf> = None;
    let mut saved_files: Vec<String> = Vec::new();
    let mut slot_acquired = false;

    let res_val: Value = async {
        let pid = plugin_id.as_deref().unwrap_or("");
        let scr = script.as_deref().unwrap_or("");
        if pid.is_empty() || scr.is_empty() {
            return json!({ "status": "error", "message": "pluginId and script required" });
        }
        let Some(cfg_path) = state.plugin_registry.find_config_by_id(pid) else {
            return json!({ "status": "error", "message": "plugin not found" });
        };
        let plugin_dir = cfg_path.parent().unwrap_or(&cfg_path).to_path_buf();
        let script_path = plugin_dir.join(scr);
        if !script_path.exists() {
            return json!({ "status": "error", "message": "script not found" });
        }
        let cfg = state
            .plugin_registry
            .get_plugin_config(pid)
            .unwrap_or_else(|| json!({}));
        let param_defs = cfg
            .get("parameters")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        for param in &param_defs {
            let p_id = param.get("id").and_then(Value::as_str).unwrap_or("");
            let ptype = param.get("type").and_then(Value::as_str).unwrap_or("");
            if p_id.is_empty()
                || param.get("required").and_then(Value::as_bool) != Some(true)
                || !matches!(ptype, "file" | "directory")
            {
                continue;
            }
            if !evaluate_show_when(param.get("showWhen"), &params_map, &param_defs) {
                continue;
            }
            let has_param_path = match params_map.get(p_id) {
                Some(Value::Array(arr)) => arr.iter().any(|v| {
                    v.as_str()
                        .map(|s| !s.trim_matches(|c: char| c.is_whitespace() || c == ',').is_empty())
                        .unwrap_or(false)
                }),
                Some(Value::String(s)) => {
                    !s.trim_matches(|c: char| c.is_whitespace() || c == ',').is_empty()
                }
                _ => false,
            };
            if has_param_path {
                continue;
            }
            let has_upload = uploaded_files
                .iter()
                .any(|(k, fname, _)| k == p_id && !fname.trim().is_empty());
            if has_upload {
                continue;
            }
            let name = param
                .get("label")
                .map(|l| {
                    if let Some(zh) = l.get("zh").and_then(Value::as_str) {
                        zh.to_string()
                    } else {
                        display_name(l)
                    }
                })
                .unwrap_or_else(|| p_id.to_string());
            return json!({ "status": "error", "message": format!("缺少必要文件: {}", name) });
        }

        let plugin_cache_dir = cfg
            .get("cache_dir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|c| plugin_dir.join(c));

        let mut queue_payload = json!({
            "pluginId": pid,
            "script": scr,
            "outDir": requested_out_dir,
            "outputContext": output_context,
            "params": params_map,
        });
        state.analysis_queue.register_job(
            &effective_run_id,
            pid,
            &get_plugin_name(&cfg, "en"),
            "r",
            "r_script",
            "",
            1,
            queue_payload.clone(),
            None,
        );
        let st_chk = Arc::clone(&state);
        if !state
            .analysis_queue
            .acquire_slot(&effective_run_id, move |rid| st_chk.is_run_cancelled(rid))
            .await
        {
            return json!({
                "status": "cancelled",
                "cancelled": true,
                "runId": effective_run_id,
                "message": "任务在排队阶段已停止",
            });
        }
        slot_acquired = true;

        let (planned_out_dir, output_exist_ok) = plan_analysis_output(
            &state,
            Some(pid),
            requested_out_dir.as_deref(),
            "r_outputs",
            output_context.as_deref() == Some("workflow"),
            false,
        );
        let (resolved_params, extra_mounts, pending_uploads) = match resolve_r_container_inputs(
            &cfg,
            &params_map,
            &planned_out_dir,
            &plugin_dir,
            plugin_cache_dir.as_deref(),
            &uploaded_files,
        ) {
            Ok(v) => v,
            Err(e) => {
                state.analysis_queue.finish_job(&effective_run_id, "failed", &e, None);
                return json!({ "status": "error", "message": e });
            }
        };

        let req_pkgs: Vec<String> = cfg
            .get("packages")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
            .unwrap_or_default();

        let mut res = run_rscript_docker(
            &state,
            &script_path,
            resolved_params,
            &planned_out_dir,
            &plugin_dir,
            &extra_mounts,
            &req_pkgs,
            plugin_cache_dir.as_deref(),
            &effective_run_id,
            pid,
            &pending_uploads,
            output_exist_ok,
            &mut out_dir_used,
            &mut saved_files,
        )
        .await;

        if let Some(ref od) = out_dir_used {
            let od_s = od.to_string_lossy().into_owned();
            queue_payload["outDir"] = json!(od_s);
            let mut upd = Map::new();
            upd.insert("out_dir".into(), json!(od_s));
            upd.insert("request_payload".into(), queue_payload);
            let _ = state.analysis_queue.update_job(&effective_run_id, upd);
        }
        if let Some(obj) = res.as_object_mut() {
            obj.insert("runId".into(), json!(effective_run_id));
        }
        state.analysis_queue.finish_job(
            &effective_run_id,
            res.get("status").and_then(Value::as_str).unwrap_or("failed"),
            res.get("message").and_then(Value::as_str).unwrap_or(""),
            out_dir_used.as_ref().map(|p| p.to_string_lossy().into_owned()).as_deref(),
        );
        res
    }
    .await;

    if slot_acquired {
        state.analysis_queue.release_slot(&effective_run_id);
    }
    state.finish_active_run(&effective_run_id);
    state.active_analysis_requests.fetch_sub(1, Ordering::SeqCst);
    if let Some(ref od) = out_dir_used {
        for fname in saved_files {
            let _ = fs::remove_file(od.join(fname));
        }
    }

    Json(with_out_dir(res_val, out_dir_used.as_deref())).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_r_package_spec_supports_cran_github_and_runiverse() {
        assert_eq!(
            parse_r_package_spec("ggplot2"),
            Some(RPackageSpec::Standard("ggplot2".into()))
        );
        assert_eq!(
            parse_r_package_spec("github::cole-trapnell-lab/monocle3"),
            Some(RPackageSpec::GitHub {
                owner: "cole-trapnell-lab".into(),
                repo: "monocle3".into(),
                subdir: None,
                git_ref: None,
            })
        );
        assert_eq!(
            parse_r_package_spec("cole-trapnell-lab/monocle3@v1.4.27"),
            Some(RPackageSpec::GitHub {
                owner: "cole-trapnell-lab".into(),
                repo: "monocle3".into(),
                subdir: None,
                git_ref: Some("v1.4.27".into()),
            })
        );
        let bpcells = parse_r_package_spec("bnprks/BPCells/r").expect("BPCells subdir spec");
        assert_eq!(bpcells.canonical_spec(), "github::bnprks/BPCells/r");
        assert_eq!(bpcells.installed_name_hint(), "BPCells");

        let url_spec = parse_r_package_spec("https://github.com/cole-trapnell-lab/monocle3.git")
            .expect("GitHub URL spec");
        assert_eq!(url_spec.canonical_spec(), "github::cole-trapnell-lab/monocle3");
        assert_eq!(url_spec.installed_name_hint(), "monocle3");

        let tree_spec = parse_r_package_spec("https://github.com/bnprks/BPCells/tree/main/r")
            .expect("GitHub tree URL");
        assert_eq!(tree_spec.canonical_spec(), "github::bnprks/BPCells/r@main");
        assert_eq!(tree_spec.installed_name_hint(), "BPCells");

        let ru = parse_r_package_spec("r-universe::SatijaLab/Seurat").expect("r-universe spec");
        assert_eq!(ru.canonical_spec(), "r-universe::satijalab/Seurat");
        assert_eq!(ru.installed_name_hint(), "Seurat");

        // Reject injection / traversal inputs
        assert!(parse_r_package_spec("ggplot2; system('id')").is_none());
        assert!(parse_r_package_spec("github::owner/../evil").is_none());
        assert!(parse_r_package_spec("owner/repo@../../bad").is_none());
        assert!(parse_r_package_spec("").is_none());
    }

    #[test]
    fn r_version_comparison_handles_numeric_and_hyphen_segments() {
        assert!(r_version_lt("1.4.0", "1.5.0"));
        assert!(r_version_lt("1.2-16", "1.2-17"));
        assert!(!r_version_lt("1.5", "1.5.0"));
        assert!(!r_version_lt("1.5.1", "1.5.0"));
        assert!(!r_version_lt("dev", "1.0.0"));

        let reqs = parse_r_dep_requirements("R (>= 4.0.0), igraph (>= 1.5.0), nloptr (>= 2.0-3), Matrix (>= 1.2-17), methods");
        assert_eq!(
            reqs,
            vec![
                ("igraph".to_string(), Some("1.5.0".to_string())),
                ("nloptr".to_string(), Some("2.0-3".to_string())),
            ]
        );
    }

    #[test]
    fn build_r_install_script_contains_binary_first_github_and_abi_fallback() {
        assert!(!R_BIOC_BINARY_BASE_CANDIDATES
            .iter()
            .any(|u| u.contains("bioc.r-universe.dev")));
        let plan = RRepoPlan {
            cran_source: "https://mirrors.tuna.tsinghua.edu.cn/CRAN".into(),
            bioc_source: "https://mirrors.tuna.tsinghua.edu.cn/bioconductor".into(),
            custom_binaries: vec!["https://example.org/primigenius-r".into()],
            cran_binaries: vec!["https://p3m.dev/cran/__linux__/noble/latest".into()],
            bioc_binaries: vec![
                "https://p3m.dev/bioconductor/__linux__/noble/latest/packages/3.23/bioc".into(),
            ],
        };
        let script = build_r_install_script(
            &[
                "ggplot2".into(),
                "github::cole-trapnell-lab/monocle3".into(),
                "r-universe::bnprks/BPCells".into(),
            ],
            &plan,
            &["https://gh-proxy.com/".into(), String::new()],
            false,
        );
        assert!(script.contains("binary_first_repos"));
        assert!(script.contains("source_only_repos"));
        assert!(script.contains("ENABLE_INSTALL_COUNTING = \"no\""));
        assert!(script.contains("is_abi_or_so_error"));
        assert!(script.contains("resolve_gh_tree"));
        assert!(script.contains("check_pkgs_batch"));
        assert!(script.contains("bioc_pinned_ver"));
        assert!(script.contains("recursive = TRUE"));
        assert!(script.contains("github::cole-trapnell-lab/monocle3"));

        let (host_path, _, _) = create_r_script_mount(&script, "test_monocle3").unwrap();
        let on_disk = fs::read_to_string(&host_path).unwrap();
        let _ = fs::remove_file(&host_path);
        assert!(on_disk.contains("ENABLE_INSTALL_COUNTING = \"no\""));
        assert!(!on_disk.contains("; \n"));
    }

    #[test]
    fn diagnose_r_install_failure_classifies_common_failures() {
        let oom = diagnose_r_install_failure(&["g++: fatal error: Killed signal terminated program".into()], 137).unwrap();
        assert_eq!(oom["code"], "OOM_KILLED");

        let abi = diagnose_r_install_failure(
            &["Error: unable to load shared object '/r_libs/nloptr/libs/nloptr.so': libnlopt.so.0: cannot open shared object file".into()],
            1,
        )
        .unwrap();
        assert_eq!(abi["code"], "ABI_OR_SHARED_LIB_MISSING");

        let compile = diagnose_r_install_failure(
            &["ERROR: compilation failed for package ‘BPCells’".into()],
            1,
        )
        .unwrap();
        assert_eq!(compile["code"], "COMPILATION_FAILED");
        assert_eq!(compile["failed_packages"][0], "BPCells");

        assert!(diagnose_r_install_failure(&[], 0).is_none());
    }

    #[test]
    fn rank_github_repo_candidates_prefers_exact_name_then_stars() {
        let items = vec![
            json!({ "full_name": "other/monocle3_shiny", "name": "monocle3_shiny", "stargazers_count": 900, "default_branch": "main" }),
            json!({ "full_name": "fork/monocle3", "name": "monocle3", "stargazers_count": 2, "default_branch": "main" }),
            json!({ "full_name": "cole-trapnell-lab/monocle3", "name": "monocle3", "stargazers_count": 474, "default_branch": "master" }),
            json!({ "full_name": "low/unused", "name": "unused", "stargazers_count": 1, "default_branch": "main" }),
        ];
        let ranked = rank_github_repo_candidates(&items, "monocle3");
        assert_eq!(ranked.len(), 3);
        assert_eq!(ranked[0].full_name, "cole-trapnell-lab/monocle3");
        assert_eq!(ranked[0].default_branch.as_deref(), Some("master"));
        assert_eq!(ranked[1].full_name, "fork/monocle3");
        assert_eq!(ranked[2].full_name, "other/monocle3_shiny");
    }

    #[tokio::test]
    async fn expand_bare_non_cran_specs_skips_known_cran_and_bioc_packages() {
        let tmp = tempfile::TempDir::new().unwrap();
        let paths = crate::config::AppPaths::for_root(tmp.path().to_path_buf(), None);
        let state = crate::config::AppState::new(paths, true);
        let cran = "https://mirrors.tuna.tsinghua.edu.cn/CRAN";
        let bioc = "https://mirrors.tuna.tsinghua.edu.cn/bioconductor";
        *state.r_repo_auto_cache.lock().unwrap() =
            Some((cran.to_string(), bioc.to_string(), Instant::now()));
        {
            let mut idx = state.r_search_index_cache.lock().await;
            idx.insert(
                format!("{}/src/contrib/PACKAGES.gz", cran),
                (vec!["ggplot2".into(), "dplyr".into()], Instant::now()),
            );
            for sub in ["bioc", "data/annotation", "data/experiment", "workflows"] {
                idx.insert(
                    format!("{}/packages/{}/{}/src/contrib/PACKAGES.gz", bioc, BIOCONDUCTOR_VERSION, sub),
                    (if sub == "bioc" { vec!["ComplexHeatmap".into()] } else { vec![] }, Instant::now()),
                );
            }
        }
        let input = vec![
            RPackageSpec::Standard("ggplot2".into()),
            RPackageSpec::Standard("ComplexHeatmap".into()),
            RPackageSpec::GitHub {
                owner: "cole-trapnell-lab".into(),
                repo: "monocle3".into(),
                subdir: None,
                git_ref: None,
            },
        ];
        let out = expand_bare_non_cran_specs(&state, &input, None, None).await;
        assert_eq!(out, input);
    }

    #[test]
    fn prefetch_helpers_and_optimized_install_script_are_well_formed() {
        let plan = RRepoPlan {
            cran_source: "https://mirrors.tuna.tsinghua.edu.cn/CRAN".into(),
            bioc_source: "https://mirrors.tuna.tsinghua.edu.cn/bioconductor".into(),
            custom_binaries: vec!["https://example.org/custom".into()],
            cran_binaries: vec!["https://p3m.dev/cran/__linux__/noble/latest".into()],
            bioc_binaries: vec![
                "https://p3m.dev/bioconductor/__linux__/noble/latest/packages/3.23/bioc".into(),
            ],
        };
        let pkgs = vec!["ggplot2".to_string(), "r-universe::bnprks/BPCells".to_string()];
        let urls = collect_repo_urls_for_prefetch(&plan, &pkgs);
        assert!(urls.contains(&"https://p3m.dev/cran/__linux__/noble/latest".to_string()));
        assert!(urls.contains(&"https://bnprks.r-universe.dev/bin/linux/noble-x86_64/4.6".to_string()));
        assert!(urls.contains(&"https://bnprks.r-universe.dev".to_string()));
        assert!(urls.contains(&"https://mirrors.tuna.tsinghua.edu.cn/CRAN".to_string()));

        let mut idx_map = HashMap::new();
        idx_map.insert(
            "https://p3m.dev/cran/__linux__/noble/latest".into(),
            "/r_pkg_cache/index/p_0123456789abcdef".into(),
        );
        let script = build_r_install_script_with_index(&pkgs, &plan, &[], false, &idx_map);
        assert!(script.contains("prefetched_index_dirs <- c(\"https://p3m.dev/cran/__linux__/noble/latest\" = \"/r_pkg_cache/index/p_0123456789abcdef\")"));
        assert!(script.contains("prefetch_and_stage_archives"));
        assert!(script.contains("bin_ncpus"));
        assert!(script.contains("verified_ok"));
        assert!(script.contains("is_valid_gzip_archive"));
    }
}
