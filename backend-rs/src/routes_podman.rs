use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::fs;
use std::net::ToSocketAddrs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::cli_binder::posix_shlex_quote;
use crate::config::AppState;
use crate::container_metrics::container_metrics;
use crate::npipe_docker::DockerStreamDemuxer;
use crate::plugin_registry::{format_duration, load_json_file};
use crate::podman_manager::{host_path_to_wsl, PodmanManager, DEFAULT_DOCKERHUB_MIRRORS};
use crate::runtime_logs::{LogCursor, LogCursorSession};
use crate::runtime_storage::{
    compact_vhdx, diagnose, enable_sparse, enable_wsl_memory_reclaim, ensure_idle, prune, GIB,
};

pub const R_VERSION: &str = "4.6.1";
pub const R_DOCKER_IMAGE_REPOSITORY: &str = "rocker/r-ver";
pub const R_DOCKER_IMAGE_TAG: &str = "4.6.1";
pub const R_DOCKER_IMAGE_DIGEST: &str =
    "sha256:18aac8c3b1fece4c60720f5f9b0dc066e04409c7de2896b28528e7be0bdd9535";
pub const R_DOCKER_IMAGE_TAGGED: &str = "rocker/r-ver:4.6.1";
pub const R_DOCKER_IMAGE: &str =
    "rocker/r-ver:4.6.1@sha256:18aac8c3b1fece4c60720f5f9b0dc066e04409c7de2896b28528e7be0bdd9535";

static RE_PODMAN_VER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(\d+\.\d+(?:\.\d+)?)").unwrap());

fn podman_api_version(mgr: &PodmanManager) -> String {
    let raw = mgr.get_podman_version().unwrap_or_default();
    if let Some(c) = RE_PODMAN_VER.captures(&raw) {
        return format!("v{}", &c[1]);
    }
    "v5.0.0".to_string()
}

fn format_bytes(n: u64) -> String {
    let mut val = n as f64;
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut i = 0usize;
    while val >= 1024.0 && i < units.len() - 1 {
        val /= 1024.0;
        i += 1;
    }
    format!("{:.1} {}", val, units[i])
}

fn unix_now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn suspend_busy_state(state: &AppState) -> Value {
    let analyses = state.active_analysis_requests.load(Ordering::SeqCst);
    let native_procs = state.native_processes.lock().unwrap().len();
    let image_pulls = usize::from(state.pull_in_progress.load(Ordering::SeqCst));
    let r_prep = usize::from(
        state
            .offline_r
            .snapshot()
            .get("state")
            .and_then(Value::as_str)
            == Some("preparing"),
    );
    let r_installs = state.r_install_jobs.active_count() + r_prep;
    let binary_installs = state.binary_install_jobs.active_count();
    let maint = usize::from(state.storage_maintenance.load(Ordering::SeqCst));
    let setup = usize::from(
        state.podman_manager.async_setup_running.load(Ordering::SeqCst)
            || state.podman_manager.setup_running.load(Ordering::SeqCst),
    );
    json!({
        "analyses": analyses,
        "native_processes": native_procs,
        "image_pulls": image_pulls,
        "r_installs": r_installs,
        "binary_installs": binary_installs,
        "storage_maintenance": maint,
        "podman_setup": setup,
    })
}

fn storage_work_active(state: &AppState) -> bool {
    if state.storage_work_requests.load(Ordering::SeqCst) > 0
        || state.shutdown_requested.load(Ordering::SeqCst)
    {
        return true;
    }
    let busy = suspend_busy_state(state);
    busy.as_object()
        .map(|m| m.values().any(|v| v.as_u64().unwrap_or(0) > 0))
        .unwrap_or(false)
}

fn attach_runtime_status(state: &AppState, ready: bool, payload: &mut Value) {
    let rt = state.podman_manager.runtime_status();
    let rt_state = rt
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("stopped")
        .to_string();
    let transport = rt
        .get("transport")
        .and_then(Value::as_str)
        .unwrap_or("stdio-yamux-unix")
        .to_string();
    let busy = suspend_busy_state(state);
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("runtime".into(), rt);
        obj.insert("runtime_state".into(), Value::String(rt_state));
        obj.insert("transport".into(), Value::String(transport));
        obj.insert("engine_ready".into(), Value::Bool(ready));
        obj.insert("active".into(), busy);
    }
}

pub async fn check_podman(State(state): State<Arc<AppState>>) -> Response {
    if state.podman_manager.is_engine_ready().await {
        Json(json!({ "status": "success" })).into_response()
    } else {
        Json(json!({ "status": "error" })).into_response()
    }
}

pub async fn runtime_status(State(state): State<Arc<AppState>>) -> Response {
    let ready = state.podman_manager.is_engine_ready().await;
    let mut active = suspend_busy_state(&state);
    if ready {
        let client = state.podman_manager.engine_client();
        let owner_filter = format!("primigenius.owner={}", state.podman_manager.runtime.identity);
        let mut filters = HashMap::new();
        filters.insert("label", vec![owner_filter.as_str()]);
        match client
            .list_containers(false, Some(&filters), Duration::from_secs(5))
            .await
        {
            Ok(list) => {
                if let Some(obj) = active.as_object_mut() {
                    obj.insert("containers".into(), Value::from(list.len()));
                }
            }
            Err(e) => {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "status": "error", "message": e, "active": active })),
                )
                    .into_response();
            }
        }
    }
    Json(json!({
        "status": "success",
        "runtime": state.podman_manager.runtime_status(),
        "active": active,
    }))
    .into_response()
}

pub async fn podman_client_type(State(state): State<Arc<AppState>>) -> Response {
    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({
            "status": "error",
            "client_type": "none",
            "message": "No Runtime client available",
        }))
        .into_response();
    }
    Json(json!({
        "status": "success",
        "client_type": "docker-sdk",
        "message": "Using the built-in container engine",
    }))
    .into_response()
}

// ---- Network profile & custom mirrors ----

fn safe_network_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "cn" => "cn",
        "global" => "global",
        _ => "auto",
    }
}

fn network_profile_path(state: &AppState) -> PathBuf {
    state
        .paths
        .app_install_dir
        .join(".primigenius_network_profile.json")
}

fn custom_mirrors_path(state: &AppState) -> PathBuf {
    state
        .paths
        .base_dir
        .join(".primigenius_custom_mirrors.json")
}

pub fn effective_network_mode(state: &AppState) -> &'static str {
    if let Ok(env_val) = std::env::var("PRIMIGENIUS_NETWORK_MODE") {
        let trimmed = env_val.trim().to_ascii_lowercase();
        if matches!(trimmed.as_str(), "auto" | "cn" | "global") {
            return safe_network_mode(&trimmed);
        }
    }
    let p = network_profile_path(state);
    if let Ok(raw) = fs::read_to_string(p) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(m) = v.get("mode").and_then(Value::as_str) {
                return safe_network_mode(m);
            }
        }
    }
    "auto"
}

fn mode_strategy(mode: &str) -> Value {
    match mode {
        "cn" => json!({
            "search_sources": ["hub", "offline", "index", "engine"],
            "prefer_ipv4": true,
            "search_timeouts": [1.2, 2.5],
        }),
        "global" => json!({
            "search_sources": ["engine", "hub", "index", "offline"],
            "prefer_ipv4": false,
            "search_timeouts": [4.0, 8.0, 12.0],
        }),
        _ => json!({
            "search_sources": ["engine", "hub", "index", "offline"],
            "prefer_ipv4": true,
            "search_timeouts": [3.0, 5.0, 8.0],
        }),
    }
}

pub async fn podman_network_profile_get(State(state): State<Arc<AppState>>) -> Response {
    let mode = effective_network_mode(&state);
    Json(json!({
        "status": "success",
        "mode": mode,
        "mode_options": ["auto", "cn", "global"],
        "strategy": mode_strategy(mode),
    }))
    .into_response()
}

pub async fn podman_network_profile_set(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let mode = safe_network_mode(data.get("mode").and_then(Value::as_str).unwrap_or("auto"));
    let p = network_profile_path(&state);
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = json!({ "mode": mode, "updated_at": unix_now_secs() as u64 });
    let _ = fs::write(p, serde_json::to_string_pretty(&payload).unwrap_or_default());
    Json(json!({
        "status": "success",
        "mode": mode,
        "strategy": mode_strategy(mode),
    }))
    .into_response()
}

pub fn load_custom_mirrors(state: &AppState) -> Vec<String> {
    let p = custom_mirrors_path(state);
    if let Ok(raw) = fs::read_to_string(p) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(arr) = v.get("mirrors").and_then(Value::as_array) {
                return arr
                    .iter()
                    .filter_map(|x| x.as_str().map(ToString::to_string))
                    .collect();
            }
        }
    }
    Vec::new()
}

pub async fn podman_custom_mirrors_get(State(state): State<Arc<AppState>>) -> Response {
    Json(json!({
        "status": "success",
        "mirrors": load_custom_mirrors(&state),
    }))
    .into_response()
}

pub async fn podman_custom_mirrors_set(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let raw_list = data
        .get("mirrors")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mirrors: Vec<String> = raw_list
        .iter()
        .filter_map(|v| v.as_str())
        .map(|s| {
            let mut m = s.trim().trim_end_matches('/');
            m = m.strip_prefix("https://").unwrap_or(m);
            m = m.strip_prefix("http://").unwrap_or(m);
            m.to_string()
        })
        .filter(|s| !s.is_empty())
        .collect();
    let p = custom_mirrors_path(&state);
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = json!({ "mirrors": mirrors, "updated_at": unix_now_secs() as u64 });
    let _ = fs::write(p, serde_json::to_string_pretty(&payload).unwrap_or_default());
    Json(json!({ "status": "success", "mirrors": mirrors })).into_response()
}

pub async fn podman_config_read(State(state): State<Arc<AppState>>) -> Response {
    let (content, path) = state.podman_manager.read_config();
    let mirrors = state.podman_manager.get_configured_mirrors(false);
    Json(json!({
        "status": "success",
        "config": content,
        "path": path,
        "registry-mirrors": mirrors,
    }))
    .into_response()
}

pub async fn podman_config_write(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let config_str = data
        .get("config")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if config_str.is_empty() {
        return Json(json!({ "status": "error", "message": "Empty configuration" })).into_response();
    }
    match state.podman_manager.write_config(config_str) {
        Ok(path) => {
            if cfg!(windows) {
                let (_, _) = state.podman_manager.machine_stop("").await;
                tokio::time::sleep(Duration::from_secs(2)).await;
                let (_, _) = state.podman_manager.machine_start("").await;
            }
            Json(json!({ "status": "success", "path": path })).into_response()
        }
        Err(e) => Json(json!({ "status": "error", "message": e })).into_response(),
    }
}

pub async fn podman_mirror_configure(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let raw = data
        .get("mirrors")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mirrors: Vec<String> = raw
        .iter()
        .filter_map(Value::as_str)
        .map(|s| {
            let mut m = s.trim();
            m = m.strip_prefix("https://").unwrap_or(m);
            m = m.strip_prefix("http://").unwrap_or(m);
            m.to_string()
        })
        .filter(|s| !s.is_empty())
        .collect();
    match state.podman_manager.configure_mirror(&mirrors) {
        Ok(()) => Json(json!({ "status": "success", "mirrors": mirrors })).into_response(),
        Err(e) => Json(json!({ "status": "error", "message": e })).into_response(),
    }
}

pub async fn podman_switch_plugin_image(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let pid = data
        .get("pluginId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let new_img = data
        .get("docker_image")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if pid.is_empty() || new_img.is_empty() {
        return Json(json!({ "status": "error", "message": "Missing pluginId or docker_image" }))
            .into_response();
    }
    let Some(cfg) = state.plugin_registry.get_plugin_config(pid) else {
        return Json(json!({ "status": "error", "message": "Plugin not found" })).into_response();
    };
    let pdir = cfg
        .get("plugin_dir")
        .and_then(Value::as_str)
        .unwrap_or("");
    let cpath = Path::new(pdir).join("config.json");
    match load_json_file(&cpath) {
        Ok(mut raw) => {
            if let Some(obj) = raw.as_object_mut() {
                obj.insert("docker_image".into(), Value::String(new_img.to_string()));
            }
            match serde_json::to_string_pretty(&raw)
                .map_err(|e| e.to_string())
                .and_then(|s| fs::write(&cpath, s).map_err(|e| e.to_string()))
            {
                Ok(()) => {
                    state.plugin_registry.invalidate_plugin_cache();
                    Json(json!({ "status": "success" })).into_response()
                }
                Err(e) => Json(json!({ "status": "error", "message": e })).into_response(),
            }
        }
        Err(e) => Json(json!({ "status": "error", "message": e })).into_response(),
    }
}

// ---- Machine & Engine Lifecycle ----

pub async fn podman_machine_status(State(state): State<Arc<AppState>>) -> Response {
    Json(state.podman_manager.machine_status().await).into_response()
}

pub async fn podman_machine_init(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let data = body.map(|j| j.0).unwrap_or_else(|| json!({}));
    let cpus = data.get("cpus").and_then(Value::as_u64).unwrap_or(4);
    let mem = data.get("memory").and_then(Value::as_u64).unwrap_or(8192);
    let disk = data.get("disk_size").and_then(Value::as_u64).unwrap_or(100);
    let name = data.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let (ok, msg) = state
        .podman_manager
        .machine_init(cpus, mem, disk, name, false)
        .await;
    if ok {
        Json(json!({ "status": "success", "output": msg })).into_response()
    } else {
        Json(json!({ "status": "error", "message": msg })).into_response()
    }
}

pub async fn podman_machine_start(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let data = body.map(|j| j.0).unwrap_or_else(|| json!({}));
    let name = data.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let (ok, msg) = state.podman_manager.machine_start(name).await;
    if ok {
        Json(json!({ "status": "success", "output": msg })).into_response()
    } else {
        Json(json!({ "status": "error", "message": msg })).into_response()
    }
}

pub async fn podman_machine_stop(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let data = body.map(|j| j.0).unwrap_or_else(|| json!({}));
    let name = data.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let (ok, msg) = state.podman_manager.machine_stop(name).await;
    if ok {
        Json(json!({ "status": "success", "output": msg })).into_response()
    } else {
        Json(json!({ "status": "error", "message": msg })).into_response()
    }
}

pub async fn podman_machine_reset(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let data = body.map(|j| j.0).unwrap_or_else(|| json!({}));
    let name = data.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let cpus = data.get("cpus").and_then(Value::as_u64).unwrap_or(4);
    let mem = data.get("memory").and_then(Value::as_u64).unwrap_or(8192);
    let disk = data.get("disk_size").and_then(Value::as_u64).unwrap_or(100);
    let (ok, msg) = state
        .podman_manager
        .machine_reset(cpus, mem, disk, name)
        .await;
    if ok {
        Json(json!({ "status": "success", "output": msg })).into_response()
    } else {
        Json(json!({ "status": "error", "message": msg })).into_response()
    }
}

pub async fn podman_machine_relocate(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let new_path = data
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if new_path.is_empty() {
        return Json(json!({ "status": "error", "message": "No target path provided" }))
            .into_response();
    }
    let (ok, msg) = state.podman_manager.relocate_data_dir(new_path).await;
    if ok {
        Json(json!({ "status": "success", "new_path": msg })).into_response()
    } else {
        Json(json!({ "status": "error", "message": msg })).into_response()
    }
}

pub async fn podman_auto_setup(State(state): State<Arc<AppState>>) -> Response {
    let (ok, msg) = state.podman_manager.auto_setup().await;
    if ok {
        Json(json!({ "status": "success", "message": msg })).into_response()
    } else {
        Json(json!({ "status": "error", "message": msg })).into_response()
    }
}

#[derive(Deserialize)]
pub struct WslStatusQuery {
    pub include_usage: Option<String>,
}

pub async fn podman_wsl_status(
    State(state): State<Arc<AppState>>,
    Query(q): Query<WslStatusQuery>,
) -> Response {
    let mgr = &state.podman_manager;
    let ready = mgr.is_engine_ready().await;
    let exists = tokio::task::spawn_blocking({
        let m = Arc::clone(mgr);
        move || m.is_wsl_distro_registered()
    })
    .await
    .unwrap_or(false);
    let podman_avail = mgr.is_podman_available();
    let podman_ver = mgr.get_podman_version();
    let data_usage = if q.include_usage.as_deref() == Some("1") {
        let m = Arc::clone(mgr);
        tokio::task::spawn_blocking(move || m.get_data_usage())
            .await
            .unwrap_or_default()
    } else {
        String::new()
    };

    let mut payload = json!({
        "status": "success",
        "wsl_enabled": exists,
        "wsl2_feature_enabled": exists,
        "depends_on_wsl": cfg!(windows),
        "wsl_default_version": Value::Null,
        "wsl_distro_version": if exists { json!(2) } else { Value::Null },
        "wsl_distro_registered": exists,
        "wsl_status_text": if ready { "connected" } else if exists { "registered" } else { "not deployed" },
        "wsl_distro_list_text": "",
        "podman_available": podman_avail,
        "podman_version": podman_ver,
        "machine_exists": exists,
        "machine_running": ready,
        "api_service_running": ready,
        "setup_running": mgr.async_setup_running.load(Ordering::SeqCst) || mgr.setup_running.load(Ordering::SeqCst),
        "client_type": if ready { "docker-sdk" } else { "none" },
        "machine_name": mgr.machine_name(),
        "wsl_distro_name": mgr.wsl_distro_name(),
        "runtime_channel": mgr.runtime_channel,
        "data_dir": mgr.podman_data_dir().to_string_lossy().into_owned(),
        "config_dir": mgr.podman_config_dir.to_string_lossy().into_owned(),
        "data_usage": data_usage,
    });
    attach_runtime_status(&state, ready, &mut payload);
    Json(payload).into_response()
}

pub async fn podman_full_cleanup(State(state): State<Arc<AppState>>) -> Response {
    state.podman_manager.cleanup_all().await;
    Json(json!({ "status": "success", "message": "All Runtime data cleaned up" })).into_response()
}

pub async fn podman_api_service_start(State(state): State<Arc<AppState>>) -> Response {
    let ok = state.podman_manager.start_wsl_podman_service(false).await;
    if ok {
        Json(json!({ "status": "success", "message": "Local engine connection service started" }))
            .into_response()
    } else {
        Json(json!({ "status": "error", "message": "Failed to start API service" })).into_response()
    }
}

pub async fn podman_api_service_stop(State(state): State<Arc<AppState>>) -> Response {
    state.podman_manager.stop_wsl_podman_service().await;
    Json(json!({ "status": "success", "message": "Local engine connection service stopped" }))
        .into_response()
}

pub async fn podman_suspend(State(state): State<Arc<AppState>>) -> Response {
    let busy = suspend_busy_state(&state);
    if busy
        .as_object()
        .map(|m| m.values().any(|v| v.as_u64().unwrap_or(0) > 0))
        .unwrap_or(false)
    {
        return Json(json!({
            "status": "busy",
            "message": "Runtime was kept running because work is active.",
            "active": busy,
        }))
        .into_response();
    }
    state.podman_manager.stop_wsl_podman_service().await;
    Json(json!({
        "status": "success",
        "message": "Local connection released; WSL workloads preserved",
        "active": busy,
    }))
    .into_response()
}

pub async fn podman_resume(State(state): State<Arc<AppState>>) -> Response {
    let busy = suspend_busy_state(&state);
    let ok = state.podman_manager.start_wsl_podman_service(true).await;
    if ok {
        Json(json!({
            "status": "success",
            "active": busy,
            "message": "Local connection restored",
        }))
        .into_response()
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "status": "error",
                "active": busy,
                "message": state.podman_manager.runtime_last_error(),
            })),
        )
            .into_response()
    }
}

pub async fn podman_shutdown(State(state): State<Arc<AppState>>) -> Response {
    state.shutdown_requested.store(true, Ordering::SeqCst);
    let mgr = &state.podman_manager;

    if mgr.is_engine_ready().await {
        let client = mgr.engine_client();
        let owner_filter = format!("primigenius.owner={}", mgr.runtime.identity);
        let mut filters = HashMap::new();
        filters.insert("label", vec![owner_filter.as_str()]);
        if let Ok(list) = client
            .list_containers(false, Some(&filters), Duration::from_secs(5))
            .await
        {
            for c in list {
                if let Some(id) = c.get("Id").and_then(Value::as_str) {
                    let _ = client.stop_container(id, 5).await;
                }
            }
        }
    }

    let pids: Vec<u32> = state.native_processes.lock().unwrap().iter().copied().collect();
    if !pids.is_empty() {
        let _ = tokio::task::spawn_blocking(move || {
            for pid in pids {
                crate::routes_run::terminate_native_pid(pid);
            }
        })
        .await;
    }

    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        let busy = suspend_busy_state(&state);
        let any_busy = busy
            .as_object()
            .map(|m| m.values().any(|v| v.as_u64().unwrap_or(0) > 0))
            .unwrap_or(false);
        if !any_busy {
            break;
        }
        if Instant::now() >= deadline {
            state.shutdown_requested.store(false, Ordering::SeqCst);
            return (
                StatusCode::CONFLICT,
                Json(json!({
                    "status": "busy",
                    "active": busy,
                    "message": "Tasks are still draining; the backend was preserved",
                })),
            )
                .into_response();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let _ = state.log_journal.flush();
    mgr.stop_wsl_podman_service().await;
    state.shutdown_requested.store(false, Ordering::SeqCst);
    Json(json!({ "status": "success" })).into_response()
}

// ---- Storage diagnostics & maintenance ----

#[derive(Deserialize)]
pub struct StorageQuery {
    pub reminder: Option<String>,
}

pub async fn podman_storage(
    State(state): State<Arc<AppState>>,
    Query(q): Query<StorageQuery>,
) -> Response {
    let reminder = q.reminder.as_deref() == Some("1");
    if state.storage_maintenance.load(Ordering::SeqCst) {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "status": "busy",
                "message": "Storage maintenance or diagnosis is already in progress",
            })),
        )
            .into_response();
    }
    let Ok(_diag_guard) = state.storage_diagnostics_lock.try_lock() else {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "status": "busy",
                "message": "Storage maintenance or diagnosis is already in progress",
            })),
        )
            .into_response();
    };

    let ready = state.podman_manager.is_engine_ready().await;
    let last_work_ms = state.storage_last_work_ms.load(Ordering::Relaxed);
    let elapsed_since_work = state
        .started_at
        .elapsed()
        .as_millis()
        .saturating_sub(last_work_ms as u128);
    if reminder && (!ready || storage_work_active(&state) || elapsed_since_work < 120_000) {
        return Json(json!({ "status": "success", "reminder": false })).into_response();
    }

    let ver = podman_api_version(&state.podman_manager);
    let mut data = diagnose(&state.podman_manager, &ver, ready).await;
    let active_containers = data.get("active_containers").and_then(Value::as_u64);
    let idle = !storage_work_active(&state) && active_containers == Some(0);
    let cand_b = data.get("candidate_bytes").and_then(Value::as_u64).unwrap_or(0);
    let hint_b = data.get("compact_hint_bytes").and_then(Value::as_u64).unwrap_or(0);
    let host_free = data
        .get("host_free_bytes")
        .and_then(Value::as_u64)
        .unwrap_or(u64::MAX);
    let due = idle
        && elapsed_since_work >= 120_000
        && (cand_b >= GIB || hint_b >= 5 * GIB || (host_free < 5 * GIB && (cand_b > 0 || hint_b > 0)));

    if reminder {
        return Json(json!({ "status": "success", "reminder": due })).into_response();
    }

    if let Some(obj) = data.as_object_mut() {
        obj.insert("status".into(), Value::String("success".to_string()));
        obj.insert("idle".into(), Value::Bool(idle));
    }
    Json(data).into_response()
}

pub async fn podman_storage_maintenance(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let confirmed = data.get("confirmed").and_then(Value::as_bool) == Some(true);
    let action = data.get("action").and_then(Value::as_str).unwrap_or("");
    if !confirmed || !matches!(action, "prune" | "compact" | "sparse" | "memory_reclaim") {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "status": "error",
                "message": "A confirmed storage maintenance action is required",
            })),
        )
            .into_response();
    }
    if action == "memory_reclaim" {
        let mut result = enable_wsl_memory_reclaim();
        if let Some(err_val) = result.as_object_mut().and_then(|m| m.remove("error")) {
            let msg = err_val
                .as_str()
                .unwrap_or("Failed to update .wslconfig")
                .to_string();
            if let Some(obj) = result.as_object_mut() {
                obj.insert("status".into(), Value::String("error".to_string()));
                obj.insert("message".into(), Value::String(msg));
            }
            return (StatusCode::SERVICE_UNAVAILABLE, Json(result)).into_response();
        }
        if let Some(obj) = result.as_object_mut() {
            obj.insert("status".into(), Value::String("success".to_string()));
        }
        return Json(result).into_response();
    }
    let include_recent = data
        .get("include_recent")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let diag_busy = state.storage_diagnostics_lock.try_lock().is_err();
    {
        let _lock = state.storage_lock.lock().unwrap();
        if diag_busy || storage_work_active(&state) {
            return (
                StatusCode::CONFLICT,
                Json(json!({
                    "status": "busy",
                    "message": "Wait for current tasks and storage checks to finish",
                })),
            )
                .into_response();
        }
        state.storage_maintenance.store(true, Ordering::SeqCst);
    }

    struct MaintReset(Arc<AppState>);
    impl Drop for MaintReset {
        fn drop(&mut self) {
            *self.0.containers_cache.lock().unwrap() = None;
            *self.0.images_cache.lock().unwrap() = None;
            let _lock = self.0.storage_lock.lock().unwrap();
            let ms = self.0.started_at.elapsed().as_millis() as u64;
            self.0.storage_last_work_ms.store(ms, Ordering::Relaxed);
            self.0.storage_maintenance.store(false, Ordering::SeqCst);
        }
    }
    let _reset = MaintReset(Arc::clone(&state));

    if let Err((_, msg)) = ensure_idle(&state.podman_manager).await {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "status": "busy", "message": msg })),
        )
            .into_response();
    }

    let mut result = if action == "prune" {
        let ver = podman_api_version(&state.podman_manager);
        match prune(&state.podman_manager, &ver, include_recent).await {
            Ok(v) => v,
            Err(e) => {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "status": "error", "message": e })),
                )
                    .into_response()
            }
        }
    } else if action == "compact" {
        compact_vhdx(&state.podman_manager).await
    } else {
        enable_sparse(&state.podman_manager).await
    };

    if let Some(err_val) = result.as_object_mut().and_then(|m| m.remove("error")) {
        let msg = err_val.as_str().unwrap_or("Storage maintenance failed").to_string();
        if let Some(obj) = result.as_object_mut() {
            obj.insert("status".into(), Value::String("error".to_string()));
            obj.insert("message".into(), Value::String(msg));
        }
        return (StatusCode::SERVICE_UNAVAILABLE, Json(result)).into_response();
    }

    if let Some(obj) = result.as_object_mut() {
        obj.insert("status".into(), Value::String("success".to_string()));
    }
    Json(result).into_response()
}

// ---- Container inspection, cleanup, logs, stats, events ----

fn parse_containers(raw: &[Value], running_map: &HashMap<String, String>) -> Vec<Value> {
    let strip_pfx = [
        "docker.io/library/",
        "docker.io/",
        "index.docker.io/library/",
        "index.docker.io/",
        "registry-1.docker.io/library/",
        "registry-1.docker.io/",
    ];
    let mut result = Vec::new();
    for c in raw {
        let cid = c.get("Id").and_then(Value::as_str).unwrap_or("");
        let status = c.get("State").and_then(Value::as_str).unwrap_or("unknown");
        if matches!(status, "exited" | "dead" | "created") {
            continue;
        }
        let name = c
            .get("Names")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(Value::as_str)
            .map(|s| s.trim_start_matches('/').to_string())
            .unwrap_or_else(|| cid.chars().take(12).collect());
        let mut img: String = c
            .get("Image")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(60)
            .collect();
        for pfx in &strip_pfx {
            if let Some(rest) = img.strip_prefix(pfx) {
                img = rest.to_string();
                break;
            }
        }
        let run_id = running_map
            .iter()
            .find(|(_, v)| v.as_str() == cid)
            .map(|(k, _)| k.clone());
        result.push(json!({
            "id": cid.chars().take(12).collect::<String>(),
            "full_id": cid,
            "name": name,
            "image": img,
            "status": status,
            "created": c.get("Created").cloned().unwrap_or(json!("")),
            "run_id": run_id,
        }));
    }
    result
}

#[derive(Deserialize, Default)]
pub struct ContainersQuery {
    pub fresh: Option<String>,
}

const IMAGES_CACHE_TTL: Duration = Duration::from_secs(10);
const PODMAN_INFO_CACHE_TTL: Duration = Duration::from_secs(10);
const CONTAINERS_CACHE_TTL: Duration = Duration::from_secs(5);
const CONTAINERS_FRESH_CACHE_TTL: Duration = Duration::from_secs(2);

fn load_images_snapshot(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    if val.get("status").and_then(Value::as_str) != Some("success") {
        return None;
    }
    if !val.get("images").map(Value::is_array).unwrap_or(false) {
        return None;
    }
    Some(val)
}

fn save_images_snapshot(path: &Path, payload: &Value) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if let Ok(serialized) = serde_json::to_string(payload) {
        if fs::write(&tmp, serialized).is_ok() {
            let _ = fs::rename(&tmp, path);
        }
    }
}

pub async fn refresh_containers_cache(state: &Arc<AppState>) -> Option<Value> {
    let client = state.podman_manager.engine_client();
    let raw = client
        .list_containers(true, None, Duration::from_secs(5))
        .await
        .ok()?;
    let running = state.running_containers.read().unwrap().clone();
    let parsed = parse_containers(&raw, &running);
    let payload = json!({ "status": "success", "containers": parsed });
    *state.containers_cache.lock().unwrap() = Some((payload.clone(), Instant::now()));
    Some(payload)
}

pub fn spawn_refresh_containers_cache(state: Arc<AppState>) {
    if state.containers_refreshing.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        if state.podman_manager.is_engine_ready().await {
            let _ = refresh_containers_cache(&state).await;
        }
        state.containers_refreshing.store(false, Ordering::SeqCst);
    });
}

pub async fn refresh_images_cache(state: &Arc<AppState>) -> Option<Value> {
    let client = state.podman_manager.engine_client();
    let raw = client.list_images(false, Duration::from_secs(10)).await.ok()?;
    let parsed = parse_images(&raw);
    let payload = json!({ "status": "success", "images": parsed });
    *state.images_cache.lock().unwrap() = Some((payload.clone(), Instant::now()));
    let snap_path = state.images_snapshot_file.clone();
    let snap_payload = payload.clone();
    let _ = tokio::task::spawn_blocking(move || {
        save_images_snapshot(&snap_path, &snap_payload);
    })
    .await;
    Some(payload)
}

pub fn spawn_refresh_images_cache(state: Arc<AppState>) {
    if state.images_refreshing.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        if state.podman_manager.is_engine_ready().await {
            let _ = refresh_images_cache(&state).await;
        }
        state.images_refreshing.store(false, Ordering::SeqCst);
    });
}

pub async fn refresh_podman_info_cache(state: &Arc<AppState>) -> Option<Value> {
    let client = state.podman_manager.engine_client();
    let info = client.system_info(Duration::from_secs(5)).await.ok()?;
    let data_dir = state.podman_manager.podman_data_dir();
    let disk_loc = if data_dir.exists() {
        data_dir.to_string_lossy().into_owned()
    } else {
        String::new()
    };
    let payload = json!({
        "status": "success",
        "docker_root_dir": info.get("DockerRootDir").and_then(Value::as_str).unwrap_or(""),
        "disk_image_location": disk_loc,
        "storage_driver": info.get("Driver").and_then(Value::as_str).unwrap_or(""),
        "server_version": info.get("ServerVersion").and_then(Value::as_str).unwrap_or(""),
        "os": info.get("OperatingSystem").and_then(Value::as_str).unwrap_or(""),
        "total_memory": info.get("MemTotal").and_then(Value::as_u64).unwrap_or(0),
        "images_count": info.get("Images").and_then(Value::as_u64).unwrap_or(0),
        "containers_count": info.get("Containers").and_then(Value::as_u64).unwrap_or(0),
    });
    *state.podman_info_cache.lock().unwrap() = Some((payload.clone(), Instant::now()));
    Some(payload)
}

pub fn spawn_refresh_podman_info_cache(state: Arc<AppState>) {
    if state.podman_info_refreshing.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        if state.podman_manager.is_engine_ready().await {
            let _ = refresh_podman_info_cache(&state).await;
        }
        state.podman_info_refreshing.store(false, Ordering::SeqCst);
    });
}

pub async fn preload_runtime_caches(state: Arc<AppState>) {
    let _ = tokio::join!(
        refresh_images_cache(&state),
        refresh_podman_info_cache(&state),
        refresh_containers_cache(&state),
    );
}

pub async fn list_containers(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ContainersQuery>,
) -> Response {
    let is_fresh_req = q.fresh.as_deref() == Some("1");
    let cached_opt = state.containers_cache.lock().unwrap().clone();
    if let Some((mut cached, ts)) = cached_opt {
        let ttl = if is_fresh_req {
            CONTAINERS_FRESH_CACHE_TTL
        } else {
            CONTAINERS_CACHE_TTL
        };
        if ts.elapsed() < ttl {
            return Json(cached).into_response();
        }
        if !is_fresh_req {
            spawn_refresh_containers_cache(Arc::clone(&state));
            if let Some(obj) = cached.as_object_mut() {
                obj.insert("refreshing".into(), json!(true));
            }
            return Json(cached).into_response();
        }
    }

    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({
            "status": "error",
            "message": "Runtime connection unavailable; container state could not be read",
        }))
        .into_response();
    }
    if let Some(payload) = refresh_containers_cache(&state).await {
        return Json(payload).into_response();
    }
    Json(json!({
        "status": "error",
        "message": "Runtime connection unavailable; container state could not be read",
    }))
    .into_response()
}

pub async fn cleanup_exited_containers(State(state): State<Arc<AppState>>) -> Response {
    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({ "status": "error", "message": "Docker not running" })).into_response();
    }
    let client = state.podman_manager.engine_client();
    let owner_filter = format!("primigenius.owner={}", state.podman_manager.runtime.identity);
    let mut filters = HashMap::new();
    filters.insert("label", vec![owner_filter.as_str()]);
    let Ok(list) = client
        .list_containers(true, Some(&filters), Duration::from_secs(10))
        .await
    else {
        return Json(json!({ "status": "error", "message": "Failed to list containers" }))
            .into_response();
    };
    let mut removed = Vec::new();
    for c in list {
        let cid = c.get("Id").and_then(Value::as_str).unwrap_or("");
        let st = c.get("State").and_then(Value::as_str).unwrap_or("");
        if matches!(st, "exited" | "dead" | "created") && !cid.is_empty() {
            if client.remove_container(cid, true).await.is_ok() {
                let name = c
                    .get("Names")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                    .map(|s| s.trim_start_matches('/').to_string())
                    .unwrap_or_else(|| cid.chars().take(12).collect());
                removed.push(name);
            }
        }
    }
    *state.containers_cache.lock().unwrap() = None;
    Json(json!({ "status": "success", "removed": removed })).into_response()
}

pub async fn remove_single_container(
    State(state): State<Arc<AppState>>,
    AxumPath(container_id): AxumPath<String>,
) -> Response {
    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({ "status": "error", "message": "Docker not running" })).into_response();
    }
    let client = state.podman_manager.engine_client();
    let Ok(Some(attrs)) = client
        .inspect_container(&container_id, Duration::from_secs(10))
        .await
    else {
        return Json(json!({ "status": "success" })).into_response();
    };
    let cid = attrs
        .get("Id")
        .and_then(Value::as_str)
        .unwrap_or(&container_id)
        .to_string();
    let running = attrs
        .get("State")
        .and_then(|s| s.get("Running"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if running {
        let _ = client.kill_container(&cid).await;
    }
    match client.remove_container(&cid, true).await {
        Ok(()) => {
            state
                .running_containers
                .write()
                .unwrap()
                .retain(|_, v| v != &cid);
            Json(json!({ "status": "success" })).into_response()
        }
        Err(e) => Json(json!({ "status": "error", "message": e })).into_response(),
    }
}

fn container_detail_payload(state: &AppState, attrs: &Value) -> Value {
    let cid = attrs.get("Id").and_then(Value::as_str).unwrap_or("");
    let name = attrs
        .get("Name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim_start_matches('/');
    let st = attrs.get("State").and_then(Value::as_object);
    let cfg = attrs.get("Config").and_then(Value::as_object);
    let hcfg = attrs.get("HostConfig").and_then(Value::as_object);
    let net = attrs.get("NetworkSettings").and_then(Value::as_object);

    let status_str = st
        .and_then(|s| s.get("Status"))
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let running = st
        .and_then(|s| s.get("Running"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let started_at = st
        .and_then(|s| s.get("StartedAt"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let finished_at = st
        .and_then(|s| s.get("FinishedAt"))
        .and_then(Value::as_str)
        .unwrap_or("");

    let duration_seconds: Option<f64> = DateTime::parse_from_rfc3339(started_at).ok().and_then(|s_dt| {
        let end_dt = if running {
            Some(Utc::now())
        } else {
            DateTime::parse_from_rfc3339(finished_at)
                .ok()
                .map(|d| d.with_timezone(&Utc))
        }?;
        let diff = (end_dt - s_dt.with_timezone(&Utc)).num_milliseconds() as f64 / 1000.0;
        Some(diff.max(0.0))
    });

    let last_cached = state.container_last_stats.get(cid);
    let mounts: Vec<Value> = attrs
        .get("Mounts")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|m| {
                    json!({
                        "type": m.get("Type").and_then(Value::as_str).unwrap_or(""),
                        "source": m.get("Source").and_then(Value::as_str).unwrap_or(""),
                        "destination": m.get("Destination").and_then(Value::as_str).unwrap_or(""),
                        "mode": m.get("Mode").and_then(Value::as_str).unwrap_or(""),
                        "rw": m.get("RW").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let mut ports_out = Vec::new();
    if let Some(ports_map) = net.and_then(|n| n.get("Ports")).and_then(Value::as_object) {
        for (k, bindings) in ports_map {
            let bound: Vec<Value> = bindings
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .map(|b| {
                            json!({
                                "host_ip": b.get("HostIp").and_then(Value::as_str).unwrap_or(""),
                                "host_port": b.get("HostPort").and_then(Value::as_str).unwrap_or(""),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            ports_out.push(json!({ "container_port": k, "bindings": bound }));
        }
    }

    let env_items: Vec<Value> = cfg
        .and_then(|c| c.get("Env"))
        .and_then(Value::as_array)
        .map(|a| a.iter().take(30).cloned().collect())
        .unwrap_or_default();

    let join_cmd = |key: &str| -> String {
        match cfg.and_then(|c| c.get(key)) {
            Some(Value::Array(arr)) => arr
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" "),
            Some(Value::String(s)) => s.clone(),
            _ => String::new(),
        }
    };

    let image_ref = cfg
        .and_then(|c| c.get("Image"))
        .and_then(Value::as_str)
        .unwrap_or("");

    json!({
        "status": "success",
        "container": {
            "id": cid.chars().take(12).collect::<String>(),
            "full_id": cid,
            "name": if name.is_empty() { &cid[..cid.len().min(12)] } else { name },
            "image": image_ref,
            "image_ref": image_ref,
            "command": join_cmd("Cmd"),
            "entrypoint": join_cmd("Entrypoint"),
            "working_dir": cfg.and_then(|c| c.get("WorkingDir")).and_then(Value::as_str).unwrap_or(""),
            "user": cfg.and_then(|c| c.get("User")).and_then(Value::as_str).unwrap_or(""),
            "created": attrs.get("Created").and_then(Value::as_str).unwrap_or(""),
            "platform": attrs.get("Platform").and_then(Value::as_str).unwrap_or(""),
            "ports": ports_out,
            "mounts": mounts,
            "env": env_items,
            "labels": cfg.and_then(|c| c.get("Labels")).cloned().unwrap_or_else(|| json!({})),
            "network_mode": hcfg.and_then(|h| h.get("NetworkMode")).and_then(Value::as_str).unwrap_or(""),
            "runtime": {
                "status": status_str,
                "running": running,
                "exit_code": st.and_then(|s| s.get("ExitCode")).cloned().unwrap_or(Value::Null),
                "oom_killed": st.and_then(|s| s.get("OOMKilled")).and_then(Value::as_bool).unwrap_or(false),
                "error": st.and_then(|s| s.get("Error")).and_then(Value::as_str).unwrap_or(""),
                "started_at": started_at,
                "finished_at": finished_at,
                "duration_seconds": duration_seconds,
                "duration_human": duration_seconds.map(|d| format_duration(d as u64)).unwrap_or_default(),
                "pid": st.and_then(|s| s.get("Pid")).cloned().unwrap_or(Value::Null),
                "restart_count": attrs.get("RestartCount").and_then(Value::as_u64).unwrap_or(0),
                "size_rw": attrs.get("SizeRw").and_then(Value::as_u64).unwrap_or(0),
                "size_root_fs": attrs.get("SizeRootFs").and_then(Value::as_u64).unwrap_or(0),
                "last_stats": last_cached.as_ref().map(|(s, _)| s.clone()),
                "last_stats_at": last_cached.as_ref().map(|(_, ts)| *ts),
            }
        }
    })
}

pub async fn container_detail(
    State(state): State<Arc<AppState>>,
    AxumPath(container_id): AxumPath<String>,
) -> Response {
    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({ "status": "error", "message": "Docker not running" })).into_response();
    }
    let client = state.podman_manager.engine_client();
    match client
        .inspect_container(&container_id, Duration::from_secs(10))
        .await
    {
        Ok(Some(attrs)) => Json(container_detail_payload(&state, &attrs)).into_response(),
        Ok(None) => Json(json!({ "status": "error", "message": "Container not found" })).into_response(),
        Err(e) => Json(json!({ "status": "error", "message": e })).into_response(),
    }
}

#[derive(Deserialize)]
pub struct TailQuery {
    pub tail: Option<String>,
}

pub async fn container_logs_stream(
    State(state): State<Arc<AppState>>,
    AxumPath(container_id): AxumPath<String>,
    Query(q): Query<TailQuery>,
) -> Response {
    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({ "status": "error", "message": "Docker not running" })).into_response();
    }
    let tail = q
        .tail
        .as_deref()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(200)
        .clamp(20, 1000);
    let client = state.podman_manager.engine_client();
    let Ok(Some(attrs)) = client
        .inspect_container(&container_id, Duration::from_secs(10))
        .await
    else {
        return Json(json!({ "status": "error", "message": "Container not found" })).into_response();
    };
    let cid = attrs
        .get("Id")
        .and_then(Value::as_str)
        .unwrap_or(&container_id)
        .to_string();
    let running = attrs
        .get("State")
        .and_then(|s| s.get("Running"))
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let (tx, rx) = tokio::sync::mpsc::channel::<String>(256);
    let state_c = Arc::clone(&state);
    let cid_c = cid.clone();
    tokio::spawn(async move {
        let mut cursor = LogCursor::new();
        if let Ok(mut stream) = client
            .container_logs_stream(&cid_c, running, Some(tail), None, true)
            .await
        {
            let mut session = LogCursorSession::from_cursor(&cursor);
            let mut demux = DockerStreamDemuxer::new();
            while let Some(chunk_res) = stream.next().await {
                if let Ok(raw) = chunk_res {
                    for (_stype, payload) in demux.push(&raw) {
                        let _ = session.push_chunk(&payload, &mut |line| {
                            let _ = tx.try_send(json!({ "type": "log", "line": line }).to_string());
                        });
                    }
                } else {
                    break;
                }
            }
            for (_stype, payload) in demux.finish() {
                let _ = session.push_chunk(&payload, &mut |line| {
                    let _ = tx.try_send(json!({ "type": "log", "line": line }).to_string());
                });
            }
            if let Ok(next_cur) = session.finish(&mut |line| {
                let _ = tx.try_send(json!({ "type": "log", "line": line }).to_string());
            }) {
                cursor = next_cur;
            }
        }
        let _ = cursor;
        if let Ok(Some(final_attrs)) = client
            .inspect_container(&cid_c, Duration::from_secs(5))
            .await
        {
            let detail = container_detail_payload(&state_c, &final_attrs);
            if let Some(summary) = detail.get("container").and_then(|c| c.get("runtime")) {
                let _ = tx
                    .send(json!({ "type": "summary", "summary": summary }).to_string())
                    .await;
            }
        }
        let _ = tx.send(json!({ "type": "done" }).to_string()).await;
    });

    let hello = json!({ "type": "hello", "container_id": container_id }).to_string();
    let stream = futures_util::stream::unfold((rx, Some(hello)), |(mut rx, mut pending_hello)| async move {
        if let Some(h) = pending_hello.take() {
            return Some((
                Ok::<Event, Infallible>(Event::default().data(h)),
                (rx, None),
            ));
        }
        match tokio::time::timeout(Duration::from_secs(15), rx.recv()).await {
            Ok(Some(msg)) => Some((Ok(Event::default().data(msg)), (rx, None))),
            Ok(None) => None,
            Err(_) => Some((
                Ok(Event::default().data(json!({ "type": "heartbeat" }).to_string())),
                (rx, None),
            )),
        }
    });
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

pub async fn container_stats(
    State(state): State<Arc<AppState>>,
    AxumPath(container_id): AxumPath<String>,
) -> Response {
    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({ "status": "error", "message": "Docker not running" })).into_response();
    }
    let client = state.podman_manager.engine_client();
    match client.container_stats_once(&container_id).await {
        Ok(Some(raw)) => {
            let payload = container_metrics(&raw);
            state
                .container_last_stats
                .insert(container_id, (payload.clone(), unix_now_secs()));
            Json(json!({ "status": "success", "stats": payload })).into_response()
        }
        Ok(None) => Json(json!({ "status": "error", "message": "Container not found" })).into_response(),
        Err(e) => Json(json!({ "status": "error", "message": e })).into_response(),
    }
}

pub async fn container_stats_stream(
    State(state): State<Arc<AppState>>,
    AxumPath(container_id): AxumPath<String>,
) -> Response {
    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({ "status": "error", "message": "Docker not running" })).into_response();
    }
    let client = state.podman_manager.engine_client();
    let Ok(raw_stream) = client.container_stats_stream(&container_id).await else {
        return Json(json!({ "status": "error", "message": "Container not found" })).into_response();
    };
    let state_c = Arc::clone(&state);
    let cid = container_id.clone();

    let sse_stream = futures_util::stream::unfold(
        (raw_stream, Vec::<u8>::new(), std::collections::VecDeque::<Event>::new()),
        move |(mut s, mut buf, mut pending)| {
            let state_c = Arc::clone(&state_c);
            let cid = cid.clone();
            async move {
                if let Some(ev) = pending.pop_front() {
                    return Some((Ok::<Event, Infallible>(ev), (s, buf, pending)));
                }
                while let Some(chunk_res) = s.next().await {
                    let Ok(bytes) = chunk_res else { break };
                    buf.extend_from_slice(&bytes);
                    while let Some(pos) = memchr::memchr(b'\n', &buf) {
                        let line_bytes: Vec<u8> = buf.drain(..=pos).collect();
                        if let Ok(raw_stats) = serde_json::from_slice::<Value>(&line_bytes) {
                            if raw_stats.is_object() {
                                let payload = container_metrics(&raw_stats);
                                state_c
                                    .container_last_stats
                                    .insert(cid.clone(), (payload.clone(), unix_now_secs()));
                                let frame =
                                    json!({ "type": "stats", "stats": payload }).to_string();
                                pending.push_back(Event::default().data(frame));
                            }
                        }
                    }
                    if let Some(ev) = pending.pop_front() {
                        return Some((Ok(ev), (s, buf, pending)));
                    }
                }
                None
            }
        },
    );

    Sse::new(sse_stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

pub async fn podman_events_stream(State(state): State<Arc<AppState>>) -> Response {
    if !state.docker_events_started.swap(true, Ordering::SeqCst) {
        let state_bg = Arc::clone(&state);
        tokio::spawn(async move {
            let mut retry_delay = 3u64;
            loop {
                if state_bg.docker_events_tx.receiver_count() == 0 {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    continue;
                }
                if !state_bg.podman_manager.is_engine_ready().await {
                    tokio::time::sleep(Duration::from_secs(retry_delay)).await;
                    retry_delay = (retry_delay * 2).min(60);
                    continue;
                }
                retry_delay = 3;
                let _ = state_bg
                    .docker_events_tx
                    .send(json!({ "Type": "container", "Action": "resync" }).to_string());
                let since = (unix_now_secs() - 1.0).max(0.0) as i64;
                if let Ok(mut stream) = state_bg
                    .podman_manager
                    .engine_client()
                    .events_stream(Some(since))
                    .await
                {
                    let mut buf = Vec::new();
                    while let Some(chunk_res) = stream.next().await {
                        if state_bg.docker_events_tx.receiver_count() == 0 {
                            break;
                        }
                        let Ok(bytes) = chunk_res else { break };
                        buf.extend_from_slice(&bytes);
                        while let Some(pos) = memchr::memchr(b'\n', &buf) {
                            let line: Vec<u8> = buf.drain(..=pos).collect();
                            if let Ok(ev) = serde_json::from_slice::<Value>(&line) {
                                if ev.get("Type").and_then(Value::as_str) == Some("container") {
                                    *state_bg.containers_cache.lock().unwrap() = None;
                                    spawn_refresh_containers_cache(Arc::clone(&state_bg));
                                } else if ev.get("Type").and_then(Value::as_str) == Some("image") {
                                    *state_bg.images_cache.lock().unwrap() = None;
                                    spawn_refresh_images_cache(Arc::clone(&state_bg));
                                }
                                let _ = state_bg.docker_events_tx.send(ev.to_string());
                            }
                        }
                    }
                }
                tokio::time::sleep(Duration::from_secs(retry_delay)).await;
                retry_delay = (retry_delay * 2).min(60);
            }
        });
    }

    let rx = state.docker_events_tx.subscribe();
    let stream = futures_util::stream::unfold((rx, false), |(mut rx, sent_hello)| async move {
        if !sent_hello {
            return Some((
                Ok::<Event, Infallible>(
                    Event::default().data(json!({ "type": "hello" }).to_string()),
                ),
                (rx, true),
            ));
        }
        match tokio::time::timeout(Duration::from_secs(30), rx.recv()).await {
            Ok(Ok(msg)) => Some((Ok(Event::default().data(msg)), (rx, true))),
            _ => Some((
                Ok(Event::default().data(json!({ "type": "heartbeat" }).to_string())),
                (rx, true),
            )),
        }
    });

    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

pub async fn podman_diagnostics(State(state): State<Arc<AppState>>) -> Response {
    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({
            "podman_available": false,
            "error": "Runtime client unavailable or not running",
        }))
        .into_response();
    }
    let client = state.podman_manager.engine_client();
    let mut out = serde_json::Map::new();
    out.insert("podman_available".into(), Value::Bool(true));

    match client.system_version(Duration::from_secs(5)).await {
        Ok(v) => {
            out.insert("version".into(), v);
        }
        Err(e) => {
            out.insert("version_error".into(), Value::String(e));
        }
    }
    match client.system_info(Duration::from_secs(5)).await {
        Ok(i) => {
            out.insert("info".into(), i);
        }
        Err(e) => {
            out.insert("info_error".into(), Value::String(e));
        }
    }

    let net_check = tokio::task::spawn_blocking(|| {
        let mut reg_dns = Vec::new();
        let mut reg_err: Option<String> = None;
        match ("registry-1.docker.io", 443).to_socket_addrs() {
            Ok(addrs) => {
                for a in addrs {
                    reg_dns.push(a.ip().to_string());
                }
            }
            Err(e) => reg_err = Some(e.to_string()),
        }
        let mut tcp_results = serde_json::Map::new();
        let test_targets: Vec<String> = if reg_dns.is_empty() {
            vec!["registry-1.docker.io".to_string()]
        } else {
            reg_dns.clone()
        };
        for target in test_targets {
            match (target.as_str(), 443).to_socket_addrs() {
                Ok(mut it) => {
                    if let Some(sa) = it.next() {
                        match std::net::TcpStream::connect_timeout(&sa, Duration::from_secs(5)) {
                            Ok(_) => {
                                tcp_results.insert(target, json!({ "ok": true, "error": Value::Null }));
                            }
                            Err(e) => {
                                tcp_results
                                    .insert(target, json!({ "ok": false, "error": e.to_string() }));
                            }
                        }
                    }
                }
                Err(e) => {
                    tcp_results.insert(target, json!({ "ok": false, "error": e.to_string() }));
                }
            }
        }
        let google = ("google.com", 443)
            .to_socket_addrs()
            .ok()
            .and_then(|mut it| it.next())
            .map(|a| a.ip().to_string());
        (reg_dns, reg_err, tcp_results, google)
    })
    .await;

    if let Ok((reg_dns, reg_err, tcp_results, google)) = net_check {
        if let Some(err) = reg_err {
            out.insert("registry_dns_error".into(), Value::String(err));
        } else {
            out.insert("registry_dns".into(), json!(reg_dns));
        }
        out.insert("tcp_connect".into(), Value::Object(tcp_results));
        if let Some(g) = google {
            out.insert("google_dns".into(), Value::String(g));
        } else {
            out.insert("google_dns_error".into(), Value::String("DNS lookup failed".into()));
        }
    }

    Json(Value::Object(out)).into_response()
}

// ---- Info & Image Management ----

fn podman_loading_payload(state: &AppState, msg: &str) -> Value {
    let data_dir = state.podman_manager.podman_data_dir();
    let disk_loc = if data_dir.exists() {
        data_dir.to_string_lossy().into_owned()
    } else {
        String::new()
    };
    let exists = state.podman_manager.is_wsl_distro_registered();
    let running = false;
    json!({
        "status": "success",
        "loading": true,
        "setup_running": state.podman_manager.async_setup_running.load(Ordering::SeqCst)
            || state.podman_manager.setup_running.load(Ordering::SeqCst),
        "message": msg,
        "docker_root_dir": "",
        "disk_image_location": disk_loc,
        "storage_driver": "",
        "server_version": "",
        "os": "",
        "total_memory": 0,
        "images_count": 0,
        "containers_count": 0,
        "machine_exists": exists,
        "machine_running": running,
        "machine_status": {
            "status": "success",
            "machines": if exists { vec![json!({ "Name": state.podman_manager.machine_name(), "Running": running })] } else { Vec::new() },
            "running": running,
            "count": usize::from(exists),
            "source": if exists { "wsl-registry" } else { "setup" },
        }
    })
}

pub async fn podman_info(State(state): State<Arc<AppState>>) -> Response {
    let cached_opt = state.podman_info_cache.lock().unwrap().clone();
    if let Some((cached, ts)) = cached_opt {
        let ready = state.podman_manager.is_engine_ready().await;
        if ts.elapsed() < PODMAN_INFO_CACHE_TTL {
            let mut out = cached;
            attach_runtime_status(&state, ready, &mut out);
            return Json(out).into_response();
        }
        if ready {
            spawn_refresh_podman_info_cache(Arc::clone(&state));
            let mut out = cached;
            if let Some(obj) = out.as_object_mut() {
                obj.insert("refreshing".into(), json!(true));
            }
            attach_runtime_status(&state, true, &mut out);
            return Json(out).into_response();
        }
    }
    let ready = state.podman_manager.is_engine_ready().await;
    if !ready {
        let mut out = podman_loading_payload(&state, "Runtime deployment is starting");
        attach_runtime_status(&state, false, &mut out);
        return Json(out).into_response();
    }
    if let Some(mut payload) = refresh_podman_info_cache(&state).await {
        attach_runtime_status(&state, true, &mut payload);
        return Json(payload).into_response();
    }
    let mut out = podman_loading_payload(&state, "Runtime information is loading");
    attach_runtime_status(&state, true, &mut out);
    Json(out).into_response()
}

pub fn parse_image_ref(image_ref: &str) -> (String, Option<String>, Option<String>) {
    let r = image_ref.trim();
    let (base, digest) = if let Some((a, b)) = r.split_once('@') {
        (a, Some(b.to_string()))
    } else {
        (r, None)
    };
    let slash = base.rfind('/');
    let colon = base.rfind(':');
    if let (Some(c), s) = (colon, slash) {
        if s.map(|si| c > si).unwrap_or(true) {
            return (base[..c].to_string(), Some(base[c + 1..].to_string()), digest);
        }
    }
    (base.to_string(), None, digest)
}

fn is_pinned_r_runtime_local_ref(image_ref: &str) -> bool {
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
    tag.as_deref()
        .unwrap_or("")
        .eq_ignore_ascii_case(R_DOCKER_IMAGE_TAG)
}

fn resolve_system_image_ref(image_ref: &str) -> String {
    let raw = image_ref.trim();
    if raw.is_empty() {
        return String::new();
    }
    let (name, tag, digest) = parse_image_ref(raw);
    let norm = name
        .to_ascii_lowercase()
        .trim_start_matches("docker.io/")
        .trim_start_matches("index.docker.io/")
        .trim_start_matches("registry-1.docker.io/")
        .trim_start_matches("registry.hub.docker.com/")
        .trim_start_matches("library/")
        .to_string();
    if norm == "rocker/r-ver" && digest.is_none() {
        let t = tag.unwrap_or_default().to_ascii_lowercase();
        if t.is_empty() || t == "latest" || t == R_DOCKER_IMAGE_TAG.to_ascii_lowercase() {
            return R_DOCKER_IMAGE.to_string();
        }
    }
    raw.to_string()
}

fn parse_images(raw_images: &[Value]) -> Vec<Value> {
    let strip_pfx = [
        "docker.io/library/",
        "docker.io/",
        "index.docker.io/library/",
        "index.docker.io/",
        "registry-1.docker.io/library/",
        "registry-1.docker.io/",
        "localhost/",
    ];
    let now = Utc::now();
    let mut result = Vec::new();
    let mut seen = HashSet::new();

    for img in raw_images {
        let full_id = img.get("Id").and_then(Value::as_str).unwrap_or("");
        let short_id: String = full_id
            .strip_prefix("sha256:")
            .unwrap_or(full_id)
            .chars()
            .take(12)
            .collect();
        let labels = img
            .get("Labels")
            .or_else(|| img.get("Config").and_then(|c| c.get("Labels")))
            .and_then(Value::as_object);
        let builtin_r = labels
            .and_then(|l| l.get("org.primigenius.r-version"))
            .is_some();
        let tags: Vec<String> = img
            .get("RepoTags")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec!["<none>:<none>".to_string()]);

        let mut hide = false;
        for t in &tags {
            let mut repo_part = t.rsplit_once(':').map(|x| x.0).unwrap_or(t.as_str());
            for pfx in &strip_pfx {
                if let Some(r) = repo_part.strip_prefix(pfx) {
                    repo_part = r;
                    break;
                }
            }
            if repo_part == "primigenius-r-base"
                || repo_part.starts_with("primigenius-r-base:")
                || repo_part.starts_with("primigenius-r-base/")
            {
                hide = true;
                break;
            }
        }
        if hide && !builtin_r {
            continue;
        }

        let raw_size = img.get("Size").and_then(Value::as_u64).unwrap_or(0);
        let size_str = {
            let f = raw_size as f64;
            if f >= 1e9 {
                format!("{:.2} GB", f / 1e9)
            } else if f >= 1e6 {
                format!("{:.1} MB", f / 1e6)
            } else if f >= 1e3 {
                format!("{:.1} KB", f / 1e3)
            } else {
                format!("{} B", raw_size)
            }
        };
        let created_ts = img.get("Created").and_then(Value::as_i64).unwrap_or(0);
        let created_str = DateTime::<Utc>::from_timestamp(created_ts, 0)
            .map(|ct| {
                let days = (now - ct).num_days();
                if days < 1 {
                    "today".to_string()
                } else if days == 1 {
                    "yesterday".to_string()
                } else if days < 30 {
                    format!("{} days ago", days)
                } else if days < 365 {
                    let m = days / 30;
                    format!("{} month{} ago", m, if m > 1 { "s" } else { "" })
                } else {
                    let y = days / 365;
                    format!("{} year{} ago", y, if y > 1 { "s" } else { "" })
                }
            })
            .unwrap_or_else(|| created_ts.to_string());

        for tag in tags {
            let (orig_repo, orig_tag_opt, _) = parse_image_ref(&tag);
            let orig_tag = orig_tag_opt.unwrap_or_else(|| "latest".to_string());
            let is_sys_r = builtin_r || is_pinned_r_runtime_local_ref(&tag);
            let (display_repo, display_tag, canonical_ref, local_ref, display_name, entry_key) =
                if builtin_r {
                    let rv = labels
                        .and_then(|l| l.get("org.primigenius.r-version"))
                        .and_then(Value::as_str)
                        .unwrap_or("unknown");
                    let bv = labels
                        .and_then(|l| l.get("org.primigenius.bioconductor-version"))
                        .and_then(Value::as_str)
                        .unwrap_or("unknown");
                    let rec = labels
                        .and_then(|l| l.get("org.primigenius.recipe-version"))
                        .and_then(Value::as_str)
                        .unwrap_or("unknown");
                    let dr = "primigenius-r-base".to_string();
                    let dt = format!("r{}-bioc{}-v{}", rv, bv, rec);
                    let dn = format!("{}:{} [{}]", dr, dt, short_id);
                    (
                        dr,
                        dt,
                        full_id.to_string(),
                        full_id.to_string(),
                        dn,
                        format!("builtin-r:{}", full_id),
                    )
                } else if is_sys_r {
                    (
                        R_DOCKER_IMAGE_REPOSITORY.to_string(),
                        R_DOCKER_IMAGE_TAG.to_string(),
                        R_DOCKER_IMAGE_TAGGED.to_string(),
                        R_DOCKER_IMAGE_TAGGED.to_string(),
                        R_DOCKER_IMAGE_TAGGED.to_string(),
                        format!("system-r:{}", full_id),
                    )
                } else {
                    let mut dr = orig_repo.clone();
                    for pfx in &strip_pfx[..strip_pfx.len() - 1] {
                        if let Some(r) = dr.strip_prefix(pfx) {
                            dr = r.to_string();
                            break;
                        }
                    }
                    let cref = if orig_tag != "<none>" {
                        format!("{}:{}", dr, orig_tag)
                    } else {
                        dr.clone()
                    };
                    (
                        dr.clone(),
                        orig_tag.clone(),
                        cref,
                        tag.clone(),
                        dr,
                        format!("{}:{}", full_id, tag),
                    )
                };

            if !seen.insert(entry_key) {
                continue;
            }
            result.push(json!({
                "id": short_id,
                "full_id": full_id,
                "repo": display_repo,
                "original_repo": orig_repo,
                "original_ref": tag,
                "local_ref": local_ref,
                "canonical_ref": canonical_ref,
                "display_name": display_name,
                "is_system_r_image": is_sys_r,
                "is_builtin_r_environment": builtin_r,
                "tag": display_tag,
                "size": size_str,
                "created": created_str,
                "image_id": short_id,
            }));
        }
    }

    result.sort_by(|a, b| {
        let ra = a
            .get("repo")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let rb = b
            .get("repo")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        ra.cmp(&rb)
    });
    result
}

pub async fn podman_list_images(State(state): State<Arc<AppState>>) -> Response {
    let cached_opt = state.images_cache.lock().unwrap().clone();
    if let Some((mut cached, ts)) = cached_opt {
        if ts.elapsed() < IMAGES_CACHE_TTL {
            return Json(cached).into_response();
        }
        spawn_refresh_images_cache(Arc::clone(&state));
        if let Some(obj) = cached.as_object_mut() {
            obj.insert("refreshing".into(), json!(true));
        }
        return Json(cached).into_response();
    }
    if !state.podman_manager.is_engine_ready().await {
        let starting = state
            .podman_manager
            .async_setup_running
            .load(Ordering::SeqCst)
            || state.podman_manager.setup_running.load(Ordering::SeqCst);
        if starting {
            if let Some(mut snap) = load_images_snapshot(&state.images_snapshot_file) {
                if let Some(obj) = snap.as_object_mut() {
                    obj.insert("refreshing".into(), json!(true));
                }
                return Json(snap).into_response();
            }
        }
        return Json(json!({
            "status": if starting { "success" } else { "error" },
            "images": [],
            "loading": starting,
            "setup_running": starting,
            "message": if starting { "Container engine is starting" } else { "Local runtime connection unavailable" },
        }))
        .into_response();
    }

    if let Some(payload) = refresh_images_cache(&state).await {
        return Json(payload).into_response();
    }

    Json(json!({
        "status": "success",
        "images": [],
        "loading": true,
        "message": "Runtime images are loading",
    }))
    .into_response()
}

pub async fn podman_remove_image(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({ "status": "error", "message": "Runtime is not running" }))
            .into_response();
    }
    let image_id = data
        .get("image_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let repo = data.get("repo").and_then(Value::as_str).unwrap_or("").trim();
    if image_id.is_empty() {
        return Json(json!({ "status": "error", "message": "No image_id provided" }))
            .into_response();
    }
    let client = state.podman_manager.engine_client();
    let confirmed = data.get("confirm_r_environment").and_then(Value::as_bool) == Some(true);
    if let Ok(Some(target)) = client.inspect_image(image_id, Duration::from_secs(10)).await {
        if crate::offline_r::custom_r_image_matches_contract(&target, &state.offline_r.recipe_sha256)
        {
            if !confirmed {
                return (
                    StatusCode::CONFLICT,
                    Json(json!({
                        "status": "error",
                        "message": "Confirm deletion of the built-in R environment",
                        "requires_r_confirmation": true,
                    })),
                )
                    .into_response();
            }
            return match state.offline_r.remove(image_id, true).await {
                Ok(()) => {
                    *state.images_cache.lock().unwrap() = None;
                    Json(json!({ "status": "success" })).into_response()
                }
                Err(e) => (
                    StatusCode::CONFLICT,
                    Json(json!({ "status": "error", "message": e })),
                )
                    .into_response(),
            };
        }
        let has_r_label = target
            .get("Config")
            .and_then(|c| c.get("Labels"))
            .and_then(|l| l.get("org.primigenius.r-version"))
            .is_some();
        if has_r_label && !confirmed {
            return (
                StatusCode::CONFLICT,
                Json(json!({
                    "status": "error",
                    "message": "Confirm deletion of the built-in R environment",
                    "requires_r_confirmation": true,
                })),
            )
                .into_response();
        }
    }

    if crate::offline_r::is_pinned_r_runtime_local_ref(image_id)
        || crate::offline_r::is_pinned_r_runtime_local_ref(repo)
    {
        let st_log = Arc::clone(&state.log_journal);
        let _ = crate::offline_r::remove_custom_r_runtime_images(&client, &|m| {
            st_log.enqueue("__system__", "Linux", &[m.to_string()], false);
        })
        .await;
    }

    if repo.contains("quay.io/biocontainers/star") {
        let _ = client
            .remove_image("primigenius-star-align:latest", true)
            .await;
    }
    match client.remove_image(image_id, true).await {
        Ok(()) => {
            *state.images_cache.lock().unwrap() = None;
            Json(json!({ "status": "success" })).into_response()
        }
        Err(e) => Json(json!({ "status": "error", "message": e })).into_response(),
    }
}

fn validate_local_tar_path(raw: &str, must_exist: bool) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    let p = Path::new(trimmed);
    if trimmed.is_empty() || !p.is_absolute() {
        return Err("A local absolute path is required".to_string());
    }
    if !trimmed.to_ascii_lowercase().ends_with(".tar") {
        return Err("Only .tar image archives are supported".to_string());
    }
    if must_exist {
        if !p.is_file() {
            return Err(format!("Image archive not found: {}", trimmed));
        }
    } else if !p.parent().map(Path::is_dir).unwrap_or(false) {
        return Err(format!(
            "Export directory not found: {}",
            p.parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default()
        ));
    }
    Ok(p.to_path_buf())
}

pub async fn podman_export_image(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let image_ref = data
        .get("image")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if image_ref.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": "No image selected" })),
        )
            .into_response();
    }
    let output_path = match validate_local_tar_path(
        data.get("path").and_then(Value::as_str).unwrap_or(""),
        false,
    ) {
        Ok(p) => p,
        Err(e) => return Json(json!({ "status": "error", "message": e })).into_response(),
    };
    if !state.podman_manager.is_engine_ready().await {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "error", "message": "Runtime is not running" })),
        )
            .into_response();
    }
    let Ok(_lock) = state.image_archive_lock.try_lock() else {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "status": "error", "message": "Another image import or export is already running" })),
        )
            .into_response();
    };
    let wsl_p = match host_path_to_wsl(&output_path) {
        Ok(p) => p,
        Err(e) => return Json(json!({ "status": "error", "message": e })).into_response(),
    };
    let cmd = format!(
        "podman save --format docker-archive -o {} {}",
        posix_shlex_quote(&wsl_p),
        posix_shlex_quote(image_ref)
    );
    let mgr = Arc::clone(&state.podman_manager);
    let res = tokio::task::spawn_blocking(move || mgr.run_wsl(&cmd, Duration::from_secs(24 * 3600)))
        .await
        .ok()
        .flatten();
    match res {
        Some(o) if o.code == 0 => Json(json!({
            "status": "success",
            "path": output_path.to_string_lossy().into_owned(),
            "image": image_ref,
        }))
        .into_response(),
        Some(o) => Json(json!({
            "status": "error",
            "message": if !o.stderr.trim().is_empty() { o.stderr } else { o.stdout },
        }))
        .into_response(),
        None => Json(json!({ "status": "error", "message": "Runtime command failed" })).into_response(),
    }
}

pub async fn podman_load_image_archive(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let input_path = match validate_local_tar_path(
        data.get("path").and_then(Value::as_str).unwrap_or(""),
        true,
    ) {
        Ok(p) => p,
        Err(e) => return Json(json!({ "status": "error", "message": e })).into_response(),
    };
    if !state.podman_manager.is_engine_ready().await {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "error", "message": "Runtime is not running" })),
        )
            .into_response();
    }
    let Ok(_lock) = state.image_archive_lock.try_lock() else {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "status": "error", "message": "Another image import or export is already running" })),
        )
            .into_response();
    };
    let wsl_p = match host_path_to_wsl(&input_path) {
        Ok(p) => p,
        Err(e) => return Json(json!({ "status": "error", "message": e })).into_response(),
    };
    let cmd = format!("podman load -i {}", posix_shlex_quote(&wsl_p));
    let mgr = Arc::clone(&state.podman_manager);
    let res = tokio::task::spawn_blocking(move || mgr.run_wsl(&cmd, Duration::from_secs(24 * 3600)))
        .await
        .ok()
        .flatten();
    match res {
        Some(o) if o.code == 0 => {
            *state.images_cache.lock().unwrap() = None;
            Json(json!({
                "status": "success",
                "path": input_path.to_string_lossy().into_owned(),
                "output": format!("{}\n{}", o.stdout, o.stderr).trim(),
            }))
            .into_response()
        }
        Some(o) => Json(json!({
            "status": "error",
            "message": if !o.stderr.trim().is_empty() { o.stderr } else { o.stdout },
        }))
        .into_response(),
        None => Json(json!({ "status": "error", "message": "Runtime command failed" })).into_response(),
    }
}

#[derive(Deserialize)]
pub struct ImageSearchQuery {
    pub q: Option<String>,
    pub limit: Option<String>,
}

fn split_hub_ref(raw: &str) -> (String, String, String, String) {
    let (name, tag, _) = parse_image_ref(raw);
    let tag_s = tag.filter(|t| !t.is_empty()).unwrap_or_else(|| "latest".into());
    let mut clean = name.as_str();
    for pfx in [
        "docker.io/",
        "index.docker.io/",
        "registry-1.docker.io/",
    ] {
        if let Some(rest) = clean.strip_prefix(pfx) {
            clean = rest;
            break;
        }
    }
    let (ns, repo) = if let Some((a, b)) = clean.split_once('/') {
        (a.to_string(), b.to_string())
    } else {
        ("library".to_string(), clean.to_string())
    };
    (format!("{}/{}", ns, repo), ns, repo, tag_s)
}

pub async fn podman_search_images(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ImageSearchQuery>,
) -> Response {
    let query = q.q.as_deref().unwrap_or("").trim();
    if query.is_empty() {
        return Json(json!({ "status": "error", "message": "Empty search query" })).into_response();
    }
    let limit = q
        .limit
        .as_deref()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(25)
        .clamp(1, 100);

    let ql = query.to_ascii_lowercase();
    if ql.contains("rocker") || ql.contains("r-ver") {
        return Json(json!({
            "status": "success",
            "results": [{
                "name": R_DOCKER_IMAGE,
                "description": "Priority R runtime image (fast-path candidate).",
                "star_count": 0,
                "is_official": false,
                "is_automated": false,
            }],
            "source": "priority-fastpath",
            "warning": "Priority image fast-path enabled; pull will use mirror fallback strategy.",
        }))
        .into_response();
    }

    let http = &state.http_client;
    let mode = effective_network_mode(&state);
    let sources = match mode {
        "cn" => ["hub", "offline", "index", "engine"],
        _ => ["engine", "hub", "index", "offline"],
    };

    for src in sources {
        if src == "engine" && state.podman_manager.is_engine_ready().await {
            if let Ok(items) = state
                .podman_manager
                .engine_client()
                .search_images(query, limit)
                .await
            {
                if !items.is_empty() {
                    return Json(json!({
                        "status": "success",
                        "results": items,
                        "source": "engine",
                    }))
                    .into_response();
                }
            }
        }
        if src == "hub" || src == "index" {
            let url = if src == "hub" {
                format!(
                    "https://hub.docker.com/v2/search/repositories/?query={}&page_size={}",
                    url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>(),
                    limit
                )
            } else {
                format!(
                    "https://index.docker.io/v1/search?q={}&n={}",
                    url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>(),
                    limit
                )
            };
            if let Ok(resp) = http.get(&url).timeout(Duration::from_secs(6)).send().await {
                if let Ok(payload) = resp.json::<Value>().await {
                    let mapped: Vec<Value> = payload
                        .get("results")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|it| {
                                    let nm = it.get("name").and_then(Value::as_str)?.trim();
                                    if nm.is_empty() {
                                        return None;
                                    }
                                    let ns = it.get("namespace").and_then(Value::as_str).unwrap_or("").trim();
                                    let full = if ns.is_empty() {
                                        nm.to_string()
                                    } else {
                                        format!("{}/{}", ns, nm)
                                    };
                                    Some(json!({
                                        "name": full,
                                        "description": it.get("description").and_then(Value::as_str).unwrap_or(""),
                                        "star_count": it.get("star_count").and_then(Value::as_u64).unwrap_or(0),
                                        "is_official": it.get("is_official").and_then(Value::as_bool).unwrap_or(false),
                                        "is_automated": false,
                                    }))
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    if !mapped.is_empty() {
                        return Json(json!({
                            "status": "success",
                            "results": mapped,
                            "source": format!("{}-http-fallback", src),
                        }))
                        .into_response();
                    }
                }
            }
        }
    }

    let (normalized, _, _, _) = split_hub_ref(query);
    let mut offline = vec![json!({
        "name": normalized,
        "description": "Direct pull candidate (network fallback mode).",
        "star_count": 0,
        "is_official": normalized.starts_with("library/"),
        "is_automated": false,
    })];
    if !query.contains('/') {
        offline.push(json!({
            "name": format!("quay.io/biocontainers/{}", ql),
            "description": "Direct pull candidate (network fallback mode).",
            "star_count": 0,
            "is_official": false,
            "is_automated": false,
        }));
    }
    Json(json!({
        "status": "success",
        "results": offline,
        "source": "offline-candidate-fallback",
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct ImageQuery {
    pub image: Option<String>,
}

pub async fn podman_hub_image_size(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ImageQuery>,
) -> Response {
    let image_ref = resolve_system_image_ref(q.image.as_deref().unwrap_or(""));
    if image_ref.is_empty() {
        return Json(json!({ "status": "error", "message": "No image name" })).into_response();
    }
    let (normalized, ns, repo, tag) = split_hub_ref(&image_ref);
    let url = format!("https://hub.docker.com/v2/repositories/{}/{}/tags/{}", ns, repo, tag);
    match state
        .http_client
        .get(&url)
        .timeout(Duration::from_secs(10))
        .send()
        .await
    {
        Ok(resp) => match resp.json::<Value>().await {
            Ok(data) => {
                let full_size = data.get("full_size").and_then(Value::as_u64).unwrap_or(0);
                Json(json!({
                    "status": "success",
                    "full_size": full_size,
                    "size_str": format_bytes(full_size),
                    "image": normalized,
                    "tag": tag,
                }))
                .into_response()
            }
            Err(e) => Json(json!({ "status": "error", "message": e.to_string() })).into_response(),
        },
        Err(e) => Json(json!({ "status": "error", "message": e.to_string() })).into_response(),
    }
}

pub async fn podman_hub_image_detail(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ImageQuery>,
) -> Response {
    let image_ref = resolve_system_image_ref(q.image.as_deref().unwrap_or(""));
    if image_ref.is_empty() {
        return Json(json!({ "status": "error", "message": "No image name" })).into_response();
    }
    let (normalized, ns, repo, tag) = split_hub_ref(&image_ref);
    let repo_api = format!("https://hub.docker.com/v2/repositories/{}/{}", ns, repo);
    let tag_api = format!("https://hub.docker.com/v2/repositories/{}/{}/tags/{}", ns, repo, tag);
    let client = &state.http_client;
    let timeout = Duration::from_secs(8);

    let (repo_data, tag_data) = tokio::join!(
        async {
            client
                .get(&repo_api)
                .timeout(timeout)
                .send()
                .await
                .ok()?
                .json::<Value>()
                .await
                .ok()
        },
        async {
            client
                .get(&tag_api)
                .timeout(timeout)
                .send()
                .await
                .ok()?
                .json::<Value>()
                .await
                .ok()
        }
    );
    if repo_data.is_none() && tag_data.is_none() {
        return Json(json!({ "status": "error", "message": "Docker Hub request failed" }))
            .into_response();
    }
    let full_size = tag_data
        .as_ref()
        .and_then(|t| t.get("full_size"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let arches: Vec<String> = tag_data
        .as_ref()
        .and_then(|t| t.get("images"))
        .and_then(Value::as_array)
        .map(|arr| {
            let mut out = Vec::new();
            for img in arr {
                let parts: Vec<&str> = ["os", "architecture", "variant"]
                    .iter()
                    .filter_map(|k| img.get(*k).and_then(Value::as_str).filter(|s| !s.is_empty()))
                    .collect();
                let item = parts.join("/");
                if !item.is_empty() && !out.contains(&item) {
                    out.push(item);
                }
            }
            out
        })
        .unwrap_or_default();
    let full_desc = repo_data
        .as_ref()
        .and_then(|r| r.get("full_description"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let full_desc_trim: String = if full_desc.chars().count() > 12000 {
        format!("{}\n...", full_desc.chars().take(12000).collect::<String>())
    } else {
        full_desc.to_string()
    };

    Json(json!({
        "status": "success",
        "image": normalized,
        "namespace": ns,
        "repo": repo,
        "tag": tag,
        "hub_url": format!("https://hub.docker.com/r/{}/{}", ns, repo),
        "description": repo_data.as_ref().and_then(|r| r.get("description")).and_then(Value::as_str).unwrap_or(""),
        "full_description": full_desc_trim,
        "star_count": repo_data.as_ref().and_then(|r| r.get("star_count")).and_then(Value::as_u64).unwrap_or(0),
        "pull_count": repo_data.as_ref().and_then(|r| r.get("pull_count")).and_then(Value::as_u64).unwrap_or(0),
        "is_official": repo_data.as_ref().and_then(|r| r.get("is_official")).and_then(Value::as_bool).unwrap_or(false),
        "last_updated": tag_data.as_ref().and_then(|t| t.get("last_updated")).and_then(Value::as_str)
            .or_else(|| repo_data.as_ref().and_then(|r| r.get("last_updated")).and_then(Value::as_str))
            .unwrap_or(""),
        "full_size": full_size,
        "size_str": format_bytes(full_size),
        "architectures": arches,
        "source": "hub-v2",
    }))
    .into_response()
}

pub async fn podman_pull_image(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let image_name = resolve_system_image_ref(data.get("image").and_then(Value::as_str).unwrap_or(""));
    let archive_only = data.get("archive_only").and_then(Value::as_bool) == Some(true);
    if image_name.is_empty() {
        return Json(json!({ "status": "error", "message": "No image name provided" }))
            .into_response();
    }
    if archive_only && image_name != R_DOCKER_IMAGE {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "status": "error",
                "message": "Archive fallback is only available for the pinned R image",
            })),
        )
            .into_response();
    }

    let (tx, rx) = tokio::sync::mpsc::channel::<String>(128);
    let state_c = Arc::clone(&state);
    tokio::spawn(async move {
        let _pull_guard = state_c.image_pull_lock.lock().await;
        state_c.pull_in_progress.store(true, Ordering::SeqCst);
        let client = state_c.podman_manager.engine_client();
        if !state_c.podman_manager.is_engine_ready().await {
            state_c.pull_in_progress.store(false, Ordering::SeqCst);
            let _ = tx
                .send(
                    json!({ "type": "error", "message": "Cannot connect to Local engine connection" })
                        .to_string(),
                )
                .await;
            return;
        }

        // Try direct candidate then configured Docker Hub mirrors if applicable
        let mut candidates = vec![image_name.clone()];
        let (name_part, tag_part, dig_part) = parse_image_ref(&image_name);
        if !name_part.contains('.') {
            let repo_path = if name_part.contains('/') {
                name_part.clone()
            } else {
                format!("library/{}", name_part)
            };
            let suffix = if let Some(d) = &dig_part {
                format!("@{}", d)
            } else {
                format!(":{}", tag_part.as_deref().unwrap_or("latest"))
            };
            let mut mirrors = load_custom_mirrors(&state_c);
            if mirrors.is_empty() {
                mirrors = state_c.podman_manager.get_configured_mirrors(true);
            }
            if mirrors.is_empty() {
                mirrors = DEFAULT_DOCKERHUB_MIRRORS.iter().map(|s| (*s).to_string()).collect();
            }
            for m in mirrors {
                candidates.push(format!("{}/{}{}", m, repo_path, suffix));
            }
        }

        let mut succeeded = false;
        let mut errs = Vec::new();
        if !archive_only {
            for cand in candidates {
                let _ = tx
                    .send(json!({ "type": "status", "status": format!("Trying {}...", cand), "id": "" }).to_string())
                    .await;
                match client.pull_image_stream(&cand, None).await {
                    Ok(mut stream) => {
                        let mut buf = Vec::new();
                        let mut cand_err = None;
                        while let Some(chunk_res) = stream.next().await {
                            match chunk_res {
                                Ok(bytes) => {
                                    buf.extend_from_slice(&bytes);
                                    while let Some(pos) = memchr::memchr(b'\n', &buf) {
                                        let line: Vec<u8> = buf.drain(..=pos).collect();
                                        if let Ok(v) = serde_json::from_slice::<Value>(&line) {
                                            if let Some(err) = v.get("error").and_then(Value::as_str) {
                                                cand_err = Some(err.to_string());
                                            } else if let Some(st) = v.get("status").and_then(Value::as_str) {
                                                let _ = tx
                                                    .send(json!({
                                                        "type": "status",
                                                        "status": st,
                                                        "id": v.get("id").and_then(Value::as_str).unwrap_or(""),
                                                    }).to_string())
                                                    .await;
                                            }
                                        }
                                    }
                                }
                                Err(e) => {
                                    cand_err = Some(e);
                                    break;
                                }
                            }
                        }
                        if cand_err.is_none() {
                            if cand != image_name {
                                let (orig_repo, orig_tag, _) = parse_image_ref(&image_name);
                                let _ = client
                                    .tag_image(&cand, &orig_repo, orig_tag.as_deref().unwrap_or("latest"))
                                    .await;
                            }
                            succeeded = true;
                            break;
                        } else if let Some(e) = cand_err {
                            errs.push(format!("{}: {}", cand, e));
                        }
                    }
                    Err(e) => errs.push(format!("{}: {}", cand, e)),
                }
            }
        }

        if !succeeded && image_name == R_DOCKER_IMAGE {
            let _ = tx
                .send(
                    json!({
                        "type": "status",
                        "status": "Downloading verified PrimiGenius R image archive...",
                        "id": "archive"
                    })
                    .to_string(),
                )
                .await;
            let mode = effective_network_mode(&state_c);
            let tx_c = tx.clone();
            let log_cb: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(move |msg| {
                let _ = tx_c.try_send(
                    json!({ "type": "status", "status": msg, "id": "archive" }).to_string(),
                );
            });
            match crate::offline_r::install_pinned_r_image_archive(
                &state_c.podman_manager,
                mode,
                log_cb,
            )
            .await
            {
                Ok(()) => succeeded = true,
                Err(e) => errs.push(format!("PrimiGenius release archive: {}", e)),
            }
        }

        state_c.pull_in_progress.store(false, Ordering::SeqCst);
        if succeeded {
            *state_c.images_cache.lock().unwrap() = None;
            let _ = tx.send(json!({ "type": "done" }).to_string()).await;
        } else {
            let _ = tx
                .send(json!({ "type": "error", "message": errs.join("; ") }).to_string())
                .await;
        }
    });

    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        match tokio::time::timeout(Duration::from_secs(10), rx.recv()).await {
            Ok(Some(msg)) => Some((Ok::<Event, Infallible>(Event::default().data(msg)), rx)),
            Ok(None) => None,
            Err(_) => Some((
                Ok(Event::default().comment("keepalive")),
                rx,
            )),
        }
    });

    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}
