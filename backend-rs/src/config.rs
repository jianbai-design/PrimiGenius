use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::analysis_queue::AnalysisTaskManager;
use crate::java_runtime::JavaRuntimeManager;
use crate::library_compat::resolve_library;
use crate::log_journal::LogJournal;
use crate::offline_r::{
    OfflineR, RPackageRwLock, BIOCONDUCTOR_VERSION, R_CUSTOM_IMAGE, R_CUSTOM_RECIPE_VERSION,
    R_LIBRARY_GENERATION,
};
use crate::plugin_registry::PluginRegistry;
use crate::podman_manager::PodmanManager;
use crate::preview::PreviewManager;
use crate::routes_podman::{R_DOCKER_IMAGE, R_DOCKER_IMAGE_DIGEST, R_VERSION};
use crate::state_db::{ExpiringCache, PathLocks, PersistentRegistry, StateDatabase};
use crate::wsl_io_accel::WslRLibsAccelerator;

#[derive(Clone, Debug)]
pub struct AppPaths {
    pub base_dir: PathBuf,
    pub is_frozen: bool,
    pub app_install_dir: PathBuf,
    pub plugins_dir: PathBuf,
    pub user_docs: PathBuf,
    pub log_dir: PathBuf,
    pub runtime_channel: String,
    pub podman_data_dir: PathBuf,
}

impl AppPaths {
    pub fn discover() -> Self {
        let exe_path = env::current_exe().unwrap_or_else(|_| PathBuf::from("app.exe"));
        let exe_dir = exe_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));

        let is_frozen = is_frozen_layout(&exe_dir);
        let app_install_dir = if let Ok(override_dir) = env::var("PRIMIGENIUS_APP_INSTALL_DIR") {
            let trimmed = override_dir.trim();
            if !trimmed.is_empty() {
                PathBuf::from(trimmed)
            } else {
                infer_install_dir(&exe_dir, is_frozen)
            }
        } else {
            infer_install_dir(&exe_dir, is_frozen)
        };

        let runtime_channel = env::var("PRIMIGENIUS_CHANNEL")
            .ok()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| matches!(s.as_str(), "stable" | "dev"))
            .unwrap_or_else(|| {
                if is_frozen {
                    "stable".to_string()
                } else {
                    "dev".to_string()
                }
            });

        let plugins_dir = app_install_dir.join("plugins");
        let user_docs = app_install_dir.join("outputs");
        let _ = fs::create_dir_all(&user_docs);

        let log_dir = env::var("PRIMIGENIUS_LOG_DIR")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| app_install_dir.join("logs"));
        let _ = fs::create_dir_all(&log_dir);

        let podman_data_dir = app_install_dir.join(if runtime_channel == "dev" {
            "podman-data-dev"
        } else {
            "podman-data"
        });

        Self {
            base_dir: exe_dir,
            is_frozen,
            app_install_dir,
            plugins_dir,
            user_docs,
            log_dir,
            runtime_channel,
            podman_data_dir,
        }
    }

    pub fn for_root(app_install_dir: impl Into<PathBuf>, log_dir: Option<PathBuf>) -> Self {
        let root = app_install_dir.into();
        let plugins_dir = root.join("plugins");
        let user_docs = root.join("outputs");
        let _ = fs::create_dir_all(&user_docs);
        let resolved_log_dir = log_dir.unwrap_or_else(|| root.join("logs"));
        let _ = fs::create_dir_all(&resolved_log_dir);
        let podman_data_dir = root.join("podman-data-dev");
        Self {
            base_dir: root.join("backend-rs"),
            is_frozen: false,
            app_install_dir: root,
            plugins_dir,
            user_docs,
            log_dir: resolved_log_dir,
            runtime_channel: "dev".to_string(),
            podman_data_dir,
        }
    }
}

pub(crate) fn is_frozen_layout(exe_dir: &Path) -> bool {
    let dir_name = exe_dir
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("backend"))
        .unwrap_or(false);
    let parent_name = exe_dir
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("resources"))
        .unwrap_or(false);
    dir_name && parent_name
}

pub(crate) fn infer_install_dir(exe_dir: &Path, is_frozen: bool) -> PathBuf {
    if is_frozen {
        if let Some(install_root) = exe_dir.parent().and_then(|p| p.parent()) {
            return install_root.to_path_buf();
        }
    }
    for ancestor in exe_dir.ancestors() {
        if ancestor.join("package.json").is_file() || ancestor.join("plugins").is_dir() {
            return ancestor.to_path_buf();
        }
    }
    env::current_dir().unwrap_or_else(|_| exe_dir.to_path_buf())
}

/// Normalize path lexically and resolve symlinks on the deepest existing prefix.
pub fn resolve_real_path(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };

    if let Ok(canon) = fs::canonicalize(&abs) {
        return strip_verbatim_prefix(&canon);
    }

    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut probe = abs.as_path();
    while let Some(parent) = probe.parent() {
        if let Some(name) = probe.file_name() {
            tail.push(name.to_os_string());
        }
        if parent.exists() {
            let mut base = fs::canonicalize(parent)
                .map(|p| strip_verbatim_prefix(&p))
                .unwrap_or_else(|_| lexical_normalize(parent));
            for seg in tail.into_iter().rev() {
                base.push(seg);
            }
            return lexical_normalize(&base);
        }
        probe = parent;
    }

    lexical_normalize(&abs)
}

#[cfg(windows)]
fn strip_verbatim_prefix(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{}", rest));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    p.to_path_buf()
}

#[cfg(not(windows))]
fn strip_verbatim_prefix(p: &Path) -> PathBuf {
    p.to_path_buf()
}

pub fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(s) => out.push(s),
        }
    }
    out
}

pub fn norm_case_string(path: &Path) -> String {
    let resolved = resolve_real_path(path);
    let s = resolved.to_string_lossy().replace('/', "\\");
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

/// Safely check if `target_path` is within `allowed_root` using realpath + component containment.
pub fn is_subpath(target_path: &Path, allowed_root: &Path, allow_equal: bool) -> bool {
    let target = resolve_real_path(target_path);
    let root = resolve_real_path(allowed_root);

    let t_comps: Vec<String> = target
        .components()
        .map(|c| {
            let s = c.as_os_str().to_string_lossy().into_owned();
            if cfg!(windows) {
                s.to_ascii_lowercase()
            } else {
                s
            }
        })
        .collect();
    let r_comps: Vec<String> = root
        .components()
        .map(|c| {
            let s = c.as_os_str().to_string_lossy().into_owned();
            if cfg!(windows) {
                s.to_ascii_lowercase()
            } else {
                s
            }
        })
        .collect();

    if r_comps.is_empty() || t_comps.len() < r_comps.len() {
        return false;
    }
    if t_comps[..r_comps.len()] != r_comps[..] {
        return false;
    }
    if !allow_equal && t_comps.len() == r_comps.len() {
        return false;
    }
    true
}

pub fn slash_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[derive(Clone, Debug)]
pub struct ScannedRPackage {
    pub package: String,
    pub version: String,
    pub builtin: bool,
    pub deps: Vec<String>,
}

pub struct RPackagesCacheState {
    pub packages: Option<Value>,
    pub scanned: Option<Vec<ScannedRPackage>>,
    pub updated_at: Option<Instant>,
    pub revision: u64,
    pub pkg_set_lower: HashMap<String, String>,
}

#[derive(Clone)]
pub struct AppState {
    pub paths: Arc<AppPaths>,
    pub log_journal: Arc<LogJournal>,
    pub state_db: Arc<StateDatabase>,
    pub plugin_registry: Arc<PluginRegistry>,
    pub http_client: reqwest::Client,
    pub preview_manager: Arc<PreviewManager>,
    pub podman_manager: Arc<PodmanManager>,
    pub java_runtime: Arc<JavaRuntimeManager>,
    pub analysis_queue: Arc<AnalysisTaskManager>,
    pub offline_r: Arc<OfflineR>,
    pub wsl_rlibs_accel: Arc<WslRLibsAccelerator>,
    pub r_libs_dir: PathBuf,
    pub r_pkg_cache_dir: PathBuf,
    pub r_runtime_state_file: PathBuf,
    pub r_preflight_cache_file: PathBuf,
    pub r_package_rw_lock: Arc<RPackageRwLock>,
    pub r_install_jobs: Arc<PersistentRegistry>,
    pub binary_install_jobs: Arc<PersistentRegistry>,
    pub webapp_file_tokens: Arc<PersistentRegistry>,
    pub path_locks: Arc<PathLocks>,
    pub authorized_output_roots: Arc<RwLock<HashSet<PathBuf>>>,
    pub desktop_token_override: Option<String>,
    pub shutdown_requested: Arc<AtomicBool>,
    pub storage_maintenance: Arc<AtomicBool>,
    pub storage_work_requests: Arc<AtomicUsize>,
    pub storage_last_work_ms: Arc<AtomicU64>,
    pub started_at: Instant,
    pub r_image: Arc<RwLock<String>>,
    pub storage_lock: Arc<Mutex<()>>,
    pub storage_diagnostics_lock: Arc<tokio::sync::Mutex<()>>,
    pub image_archive_lock: Arc<tokio::sync::Mutex<()>>,
    pub image_pull_lock: Arc<tokio::sync::Mutex<()>>,
    pub pull_in_progress: Arc<AtomicBool>,
    pub active_analysis_requests: Arc<AtomicUsize>,
    pub running_containers: Arc<RwLock<HashMap<String, String>>>,
    pub active_runs: Arc<Mutex<HashSet<String>>>,
    pub cancelled_runs: Arc<Mutex<HashSet<String>>>,
    pub running_native_pids: Arc<Mutex<HashMap<String, u32>>>,
    pub native_processes: Arc<Mutex<HashSet<u32>>>,
    pub image_exists_cache: Arc<RwLock<HashSet<String>>>,
    pub r_runtime_repo: Arc<RwLock<String>>,
    pub r_repo_auto_cache: Arc<Mutex<Option<(String, String, Instant)>>>,
    pub r_repo_probe_running: Arc<AtomicBool>,
    pub r_binary_repo_cache: Arc<Mutex<Option<(Vec<String>, Vec<String>, Instant)>>>,
    pub r_github_proxy_cache: Arc<Mutex<Option<(Vec<String>, Instant)>>>,
    pub r_packages_cache: Arc<Mutex<RPackagesCacheState>>,
    pub r_packages_refreshing: Arc<AtomicBool>,
    pub r_preflight_cache: Arc<Mutex<HashMap<String, f64>>>,
    pub r_search_index_cache: Arc<tokio::sync::Mutex<HashMap<String, (Vec<String>, Instant)>>>,
    pub r_search_result_cache: Arc<ExpiringCache<Value>>,
    pub r_install_sem: Arc<tokio::sync::Semaphore>,
    pub r_install_queued: Arc<AtomicUsize>,
    pub binary_install_sem: Arc<tokio::sync::Semaphore>,
    pub binary_install_queued: Arc<AtomicUsize>,
    pub analysis_async_sem: Arc<tokio::sync::Semaphore>,
    pub analysis_async_queued: Arc<AtomicUsize>,
    pub container_last_stats: Arc<ExpiringCache<(serde_json::Value, f64)>>,
    pub hub_manifest_cache: Arc<ExpiringCache<(bool, String)>>,
    pub pull_source_stats: Arc<ExpiringCache<(u64, u64, f64)>>,
    pub containers_cache: Arc<Mutex<Option<(serde_json::Value, Instant)>>>,
    pub images_cache: Arc<Mutex<Option<(serde_json::Value, Instant)>>>,
    pub podman_info_cache: Arc<Mutex<Option<(serde_json::Value, Instant)>>>,
    pub containers_refreshing: Arc<AtomicBool>,
    pub images_refreshing: Arc<AtomicBool>,
    pub podman_info_refreshing: Arc<AtomicBool>,
    pub images_snapshot_file: PathBuf,
    pub docker_events_tx: tokio::sync::broadcast::Sender<String>,
    pub docker_events_started: Arc<AtomicBool>,
}

fn scan_r_libs_lower(r_libs_dir: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(rd) = fs::read_dir(r_libs_dir) else {
        return map;
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("00LOCK") || name.starts_with('.') {
            continue;
        }
        if entry.path().join("DESCRIPTION").is_file() {
            map.insert(name.to_ascii_lowercase(), name);
        }
    }
    map
}

fn load_preflight_cache_file(path: &Path) -> HashMap<String, f64> {
    let mut out = HashMap::new();
    let Ok(raw) = fs::read_to_string(path) else {
        return out;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return out;
    };
    let Some(obj) = val.get("cache").and_then(Value::as_object) else {
        return out;
    };
    for (k, v) in obj {
        let ts = v
            .as_f64()
            .or_else(|| v.get("ts").and_then(Value::as_f64))
            .unwrap_or(0.0);
        if ts > 0.0 {
            out.insert(k.clone(), ts);
        }
    }
    out
}

impl AppState {
    pub fn new(paths: AppPaths, fresh_session: bool) -> Arc<Self> {
        let log_db_path = paths.log_dir.join("events.sqlite3");
        let state_db_path = paths.log_dir.join("state.sqlite3");
        let log_journal = LogJournal::new(log_db_path, fresh_session);
        let state_db = StateDatabase::new(state_db_path);
        let r_image = Arc::new(RwLock::new(
            env::var("PRIMIGENIUS_R_IMAGE")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| R_DOCKER_IMAGE.to_string()),
        ));
        let r_image_ref = Arc::clone(&r_image);
        let log_ref = Arc::clone(&log_journal);
        let plugin_registry = PluginRegistry::new(
            paths.plugins_dir.clone(),
            Arc::new(move || r_image_ref.read().unwrap().clone()),
            Arc::new(move |msg| {
                log_ref.enqueue("__system__", "Linux", &[msg.to_string()], false);
            }),
        );
        let log_pm = Arc::clone(&log_journal);
        let podman_manager = PodmanManager::new(
            paths.app_install_dir.clone(),
            Some(paths.runtime_channel.clone()),
            Arc::new(move |msg| {
                log_pm.enqueue("__system__", "Linux", &[msg.to_string()], false);
            }),
        );

        let log_java = Arc::clone(&log_journal);
        let java_runtime = JavaRuntimeManager::new(
            paths.app_install_dir.clone(),
            paths.base_dir.clone(),
            paths.is_frozen,
            Arc::new(move |msg| {
                log_java.enqueue("__system__", "Linux", &[msg.to_string()], false);
            }),
        );

        let log_q = Arc::clone(&log_journal);
        let analysis_queue = AnalysisTaskManager::new(
            Arc::clone(&state_db),
            Arc::new(move |msg| {
                log_q.enqueue("__system__", "Linux", &[msg.to_string()], false);
            }),
        );

        let primary_r_libs = paths
            .app_install_dir
            .join(format!("r_libs_{}", R_LIBRARY_GENERATION.replace('.', "_")));
        let legacy_r_libs = vec![
            paths.app_install_dir.join("r_libs"),
            paths.base_dir.join("r_libs"),
        ];
        let r_runtime_state_file = paths.app_install_dir.join(".primigenius_r_runtime.json");
        let r_libs_dir = resolve_library(
            &primary_r_libs,
            &legacy_r_libs,
            &r_runtime_state_file,
            R_VERSION,
            BIOCONDUCTOR_VERSION,
        );
        let _ = fs::create_dir_all(&r_libs_dir);
        let pkg_set_lower = scan_r_libs_lower(&r_libs_dir);

        let r_package_rw_lock =
            RPackageRwLock::new(paths.app_install_dir.join(".primigenius_r_package.lock"));

        let images_cache = Arc::new(Mutex::new(None));
        let images_cache_for_r = Arc::clone(&images_cache);
        let default_bundle = if paths.is_frozen {
            paths.app_install_dir.join("resources").join("r-environment")
        } else {
            paths.app_install_dir.join("runtime").join("r-environment")
        };
        let bundle_dir = env::var("PRIMIGENIUS_R_BUNDLE")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or(default_bundle);
        let r_env_state_dir = podman_manager.podman_config_dir.join("r-environment");
        let r_pkg_cache_dir = r_env_state_dir
            .join(format!("r_pkg_cache_{}", R_LIBRARY_GENERATION.replace('.', "_")));
        let images_snapshot_file = podman_manager.podman_config_dir.join("images-snapshot.json");
        let log_r = Arc::clone(&log_journal);
        let offline_r = OfflineR::new(
            bundle_dir,
            r_env_state_dir,
            r_libs_dir.clone(),
            Arc::clone(&r_package_rw_lock),
            Arc::clone(&podman_manager),
            paths.is_frozen,
            Arc::new(move |msg| {
                log_r.enqueue("__system__", "Linux", &[msg.to_string()], false);
            }),
            Arc::new(move |_snap| {
                *images_cache_for_r.lock().unwrap() = None;
            }),
        );

        let saved_repo = fs::read_to_string(&r_runtime_state_file)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("repo_mode").and_then(Value::as_str).map(ToString::to_string))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "auto".to_string());

        let r_preflight_cache_file = paths
            .app_install_dir
            .join(format!(".primigenius_r_preflight_cache_{}.json", R_LIBRARY_GENERATION));
        let preflight_map = load_preflight_cache_file(&r_preflight_cache_file);

        let r_install_jobs = PersistentRegistry::new(Arc::clone(&state_db), "r-install", 256, true);
        let binary_install_jobs =
            PersistentRegistry::new(Arc::clone(&state_db), "binary-install", 256, true);
        let webapp_file_tokens =
            PersistentRegistry::new(Arc::clone(&state_db), "webapp-file", 512, false);

        let (docker_events_tx, _) = tokio::sync::broadcast::channel(256);
        let http_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(4))
            .pool_idle_timeout(Duration::from_secs(60))
            .user_agent(format!("PrimiGenius/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Arc::new(Self {
            paths: Arc::new(paths),
            log_journal,
            state_db,
            plugin_registry,
            http_client,
            preview_manager: PreviewManager::new(),
            podman_manager,
            java_runtime,
            analysis_queue,
            offline_r,
            wsl_rlibs_accel: WslRLibsAccelerator::new(),
            r_libs_dir,
            r_pkg_cache_dir,
            r_runtime_state_file,
            r_preflight_cache_file,
            r_package_rw_lock,
            r_install_jobs,
            binary_install_jobs,
            webapp_file_tokens,
            path_locks: PathLocks::new(),
            authorized_output_roots: Arc::new(RwLock::new(HashSet::new())),
            desktop_token_override: None,
            shutdown_requested: Arc::new(AtomicBool::new(false)),
            storage_maintenance: Arc::new(AtomicBool::new(false)),
            storage_work_requests: Arc::new(AtomicUsize::new(0)),
            storage_last_work_ms: Arc::new(AtomicU64::new(0)),
            started_at: Instant::now(),
            r_image,
            storage_lock: Arc::new(Mutex::new(())),
            storage_diagnostics_lock: Arc::new(tokio::sync::Mutex::new(())),
            image_archive_lock: Arc::new(tokio::sync::Mutex::new(())),
            image_pull_lock: Arc::new(tokio::sync::Mutex::new(())),
            pull_in_progress: Arc::new(AtomicBool::new(false)),
            active_analysis_requests: Arc::new(AtomicUsize::new(0)),
            running_containers: Arc::new(RwLock::new(HashMap::new())),
            active_runs: Arc::new(Mutex::new(HashSet::new())),
            cancelled_runs: Arc::new(Mutex::new(HashSet::new())),
            running_native_pids: Arc::new(Mutex::new(HashMap::new())),
            native_processes: Arc::new(Mutex::new(HashSet::new())),
            image_exists_cache: Arc::new(RwLock::new(HashSet::new())),
            r_runtime_repo: Arc::new(RwLock::new(saved_repo)),
            r_repo_auto_cache: Arc::new(Mutex::new(None)),
            r_repo_probe_running: Arc::new(AtomicBool::new(false)),
            r_binary_repo_cache: Arc::new(Mutex::new(None)),
            r_github_proxy_cache: Arc::new(Mutex::new(None)),
            r_packages_cache: Arc::new(Mutex::new(RPackagesCacheState {
                packages: None,
                scanned: None,
                updated_at: None,
                revision: 0,
                pkg_set_lower,
            })),
            r_packages_refreshing: Arc::new(AtomicBool::new(false)),
            r_preflight_cache: Arc::new(Mutex::new(preflight_map)),
            r_search_index_cache: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            r_search_result_cache: Arc::new(ExpiringCache::new(128, Duration::from_secs(120))),
            r_install_sem: Arc::new(tokio::sync::Semaphore::new(1)),
            r_install_queued: Arc::new(AtomicUsize::new(0)),
            binary_install_sem: Arc::new(tokio::sync::Semaphore::new(2)),
            binary_install_queued: Arc::new(AtomicUsize::new(0)),
            analysis_async_sem: Arc::new(tokio::sync::Semaphore::new(4)),
            analysis_async_queued: Arc::new(AtomicUsize::new(0)),
            container_last_stats: Arc::new(ExpiringCache::new(1024, Duration::from_secs(300))),
            hub_manifest_cache: Arc::new(ExpiringCache::new(1024, Duration::from_secs(6 * 3600))),
            pull_source_stats: Arc::new(ExpiringCache::new(256, Duration::from_secs(24 * 3600))),
            containers_cache: Arc::new(Mutex::new(None)),
            images_cache,
            podman_info_cache: Arc::new(Mutex::new(None)),
            containers_refreshing: Arc::new(AtomicBool::new(false)),
            images_refreshing: Arc::new(AtomicBool::new(false)),
            podman_info_refreshing: Arc::new(AtomicBool::new(false)),
            images_snapshot_file,
            docker_events_tx,
            docker_events_started: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn sys_log(&self, run_id: Option<&str>, channel: &str, msg: &str) {
        let rid = run_id.filter(|s| !s.is_empty()).unwrap_or("__system__");
        self.log_journal
            .enqueue(rid, channel, &[msg.to_string()], false);
    }

    pub fn register_active_run(&self, run_id: &str) {
        if run_id.is_empty() {
            return;
        }
        self.active_runs.lock().unwrap().insert(run_id.to_string());
        self.cancelled_runs.lock().unwrap().remove(run_id);
    }

    pub fn finish_active_run(&self, run_id: &str) {
        if run_id.is_empty() {
            return;
        }
        self.active_runs.lock().unwrap().remove(run_id);
        self.cancelled_runs.lock().unwrap().remove(run_id);
        self.running_containers.write().unwrap().remove(run_id);
        self.running_native_pids.lock().unwrap().remove(run_id);
    }

    pub fn is_run_cancelled(&self, run_id: &str) -> bool {
        if self.shutdown_requested.load(Ordering::SeqCst) {
            return true;
        }
        if run_id.is_empty() {
            return false;
        }
        self.cancelled_runs.lock().unwrap().contains(run_id)
    }

    pub fn mark_run_cancelled(&self, run_id: &str) -> bool {
        if run_id.is_empty() {
            return false;
        }
        let mut matched = self.active_runs.lock().unwrap().contains(run_id)
            || self.running_containers.read().unwrap().contains_key(run_id)
            || self.running_native_pids.lock().unwrap().contains_key(run_id);
        if !matched {
            if let Some(job) = self.analysis_queue.get_job(run_id) {
                if matches!(
                    job.get("status").and_then(Value::as_str),
                    Some("pending" | "queued" | "running")
                ) {
                    matched = true;
                }
            }
        }
        if matched {
            self.cancelled_runs.lock().unwrap().insert(run_id.to_string());
            self.analysis_queue.notify_cancelled();
        }
        matched
    }

    pub fn mark_container_runs_cancelled(&self, cid: &str, label_run_id: Option<&str>) -> Vec<String> {
        let mut matched = Vec::new();
        {
            let rc = self.running_containers.read().unwrap();
            let mut canc = self.cancelled_runs.lock().unwrap();
            for (k, v) in rc.iter() {
                if v == cid || (!cid.is_empty() && (v.starts_with(cid) || cid.starts_with(v.as_str()))) {
                    canc.insert(k.clone());
                    matched.push(k.clone());
                }
            }
            if let Some(lrid) = label_run_id.filter(|s| !s.is_empty()) {
                if !matched.iter().any(|m| m == lrid)
                    && (self.active_runs.lock().unwrap().contains(lrid) || rc.contains_key(lrid))
                {
                    canc.insert(lrid.to_string());
                    matched.push(lrid.to_string());
                }
            }
        }
        if !matched.is_empty() {
            self.analysis_queue.notify_cancelled();
        }
        matched
    }

    pub fn track_native_pid(&self, pid: u32, run_id: Option<&str>) {
        self.native_processes.lock().unwrap().insert(pid);
        if let Some(rid) = run_id.filter(|s| !s.is_empty()) {
            self.running_native_pids
                .lock()
                .unwrap()
                .insert(rid.to_string(), pid);
        }
    }

    pub fn untrack_native_pid(&self, pid: u32, run_id: Option<&str>) {
        self.native_processes.lock().unwrap().remove(&pid);
        if let Some(rid) = run_id.filter(|s| !s.is_empty()) {
            let mut m = self.running_native_pids.lock().unwrap();
            if m.get(rid).copied() == Some(pid) {
                m.remove(rid);
            }
        }
    }

    pub fn save_r_runtime_state(&self, repo_mode: Option<&str>) {
        let mut cur: Value = fs::read_to_string(&self.r_runtime_state_file)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        if let Some(obj) = cur.as_object_mut() {
            if let Some(rm) = repo_mode {
                obj.insert("repo_mode".into(), Value::String(rm.to_string()));
            }
            obj.insert("runtime_schema".into(), json!(2));
            obj.insert("r_version".into(), json!(R_VERSION));
            obj.insert("bioconductor_version".into(), json!(BIOCONDUCTOR_VERSION));
            obj.insert("base_image".into(), json!(R_DOCKER_IMAGE));
            obj.insert("base_image_digest".into(), json!(R_DOCKER_IMAGE_DIGEST));
            obj.insert("custom_image".into(), json!(R_CUSTOM_IMAGE));
            obj.insert("recipe_version".into(), json!(R_CUSTOM_RECIPE_VERSION));
            obj.insert("recipe_sha256".into(), json!(crate::offline_r::r_custom_recipe_sha256()));
            obj.insert("library_generation".into(), json!(R_LIBRARY_GENERATION));
            obj.insert(
                "library_path".into(),
                json!(self.r_libs_dir.to_string_lossy().into_owned()),
            );
            obj.insert("updated_at".into(), json!(now));
        }
        let tmp = self.r_runtime_state_file.with_extension("tmp");
        if fs::write(&tmp, serde_json::to_string_pretty(&cur).unwrap_or_default()).is_ok() {
            if fs::rename(&tmp, &self.r_runtime_state_file).is_err() {
                let _ = fs::remove_file(&self.r_runtime_state_file);
                let _ = fs::rename(&tmp, &self.r_runtime_state_file);
            }
        }
    }

    pub async fn bump_r_libs_revision(&self, reason: &str) {
        let rev = {
            let mut cache = self.r_packages_cache.lock().unwrap();
            cache.revision += 1;
            cache.packages = None;
            cache.scanned = None;
            cache.updated_at = None;
            cache.pkg_set_lower = scan_r_libs_lower(&self.r_libs_dir);
            cache.revision
        };
        self.wsl_rlibs_accel.invalidate();
        let mgr = Arc::clone(&self.podman_manager);
        let dir = self.r_libs_dir.clone();
        let journal = Arc::clone(&self.log_journal);
        let log_cb: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(move |msg| {
            journal.enqueue("__system__", "R", &[msg.to_string()], false);
        });
        let _ = self.wsl_rlibs_accel.warm_async(&mgr, &dir, log_cb).await;
        if !reason.is_empty() {
            self.sys_log(
                None,
                "R",
                &format!("[SYSTEM] R libs revision bumped to {} ({})", rev, reason),
            );
        }
    }

    pub fn desktop_token(&self) -> String {
        if let Some(ref t) = self.desktop_token_override {
            return t.trim().to_string();
        }
        env::var("PRIMIGENIUS_DESKTOP_TOKEN")
            .unwrap_or_default()
            .trim()
            .to_string()
    }

    pub fn register_authorized_output_root(&self, path: &Path) {
        let real = resolve_real_path(path);
        if let Ok(mut guard) = self.authorized_output_roots.write() {
            guard.insert(real);
        }
    }

    pub fn is_allowed_preview_file(&self, fpath: &Path, req_token: Option<&str>) -> bool {
        if !fpath.is_file() {
            return false;
        }
        let real_target = resolve_real_path(fpath);
        let base_lower = real_target
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();

        const FORBIDDEN: &[&str] = &[
            "state.sqlite3",
            "state.sqlite3-wal",
            "state.sqlite3-shm",
            "events.sqlite3",
            "events.sqlite3-wal",
            "events.sqlite3-shm",
            ".primigenius_custom_mirrors.json",
            ".primigenius_network_profile.json",
            "sam",
            "system",
            "security",
            "ntds.dit",
            "id_rsa",
            "id_ed25519",
        ];
        if FORBIDDEN.contains(&base_lower.as_str()) {
            return false;
        }

        let norm = real_target.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
        for seg in norm.split('\\') {
            if matches!(seg, ".ssh" | ".gnupg" | ".aws" | "system32" | "syswow64") {
                return false;
            }
        }

        if is_subpath(&real_target, &self.paths.log_dir, true) {
            return false;
        }

        let home_dir = env::var("USERPROFILE")
            .or_else(|_| env::var("HOME"))
            .map(PathBuf::from)
            .ok();
        let bio_fw_dir = home_dir.map(|h| h.join("Documents").join("BioFramework"));

        let mut roots = vec![
            self.paths.user_docs.clone(),
            self.paths.app_install_dir.join("outputs"),
            self.paths.plugins_dir.clone(),
        ];
        if let Some(bf) = bio_fw_dir {
            roots.push(bf);
        }
        if let Ok(guard) = self.authorized_output_roots.read() {
            roots.extend(guard.iter().cloned());
        }

        for root in roots {
            if is_subpath(&real_target, &root, true) {
                return true;
            }
        }

        let configured = self.desktop_token();
        if configured.is_empty() {
            return true;
        }
        if let Some(provided) = req_token {
            return constant_time_eq(configured.as_bytes(), provided.trim().as_bytes());
        }
        false
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
