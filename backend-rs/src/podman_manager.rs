use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde_json::{json, Value};

use crate::config::{resolve_real_path, AppPaths};
use crate::embedded_runtime::{EmbeddedRuntime, RUNTIME_PROBE_TIMEOUT};
use crate::npipe_docker::OwnedEngineClient;
use crate::runtime_migration::sha256_file_hex;
use crate::runtime_selection::{
    distro_name, owned_machine, read_registrations, select_runtime, DEV, LEGACY, STABLE,
};
use crate::wsl_registration::repair_registration;

pub const DEFAULT_DOCKERHUB_MIRRORS: &[&str] = &[
    "docker.1ms.run",
    "docker.sparkcr.cn",
    "dockerproxy.net",
    "docker.1panel.live",
    "proxy.vvvv.ee",
    "hub.rat.dev",
    "docker-pull.ygxz.in",
    "docker.m.daocloud.io",
];

pub const RETIRED_DOCKERHUB_MIRRORS: &[&str] = &[
    "dytt.online",
    "docker-0.unsee.tech",
    "dockerproxy.link",
    "dockerproxy.com",
    "docker.jiaxin.site",
    "registry.cyou",
    "docker.xuanyuan.me",
    "docker.nju.edu.cn",
    "docker.mirrors.sjtug.sjtu.edu.cn",
    "05f073ad3c0010ea0f4bc00b7105ec20.mirror.swr.myhuaweicloud.com",
];

pub const MACHINE_RUNTIME_CONFIG: &str = "machine-runtime.json";
pub const DOCKER_API_VERSION: &str = "1.41";
pub const DEFAULT_CONTAINERS_CONF: &str = "[containers]\n\n[engine]\n\n[machine]\n";

#[derive(Clone, Debug)]
pub struct CmdResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub fn decode_command_output(raw: &[u8]) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let sample = &raw[..raw.len().min(200)];
    let nul_count = sample.iter().filter(|&&b| b == 0).count();
    let looks_utf16 = raw.starts_with(b"\xFF\xFE")
        || raw.starts_with(b"\xFE\xFF")
        || nul_count > (sample.len() / 5).max(2);

    if looks_utf16 {
        let slice = if raw.starts_with(b"\xFF\xFE") || raw.starts_with(b"\xFE\xFF") {
            &raw[2..]
        } else {
            raw
        };
        let be = raw.starts_with(b"\xFE\xFF");
        let u16s: Vec<u16> = slice
            .chunks_exact(2)
            .map(|c| {
                if be {
                    u16::from_be_bytes([c[0], c[1]])
                } else {
                    u16::from_le_bytes([c[0], c[1]])
                }
            })
            .collect();
        return String::from_utf16_lossy(&u16s).replace('\0', "");
    }

    if let Ok(s) = std::str::from_utf8(raw) {
        return s.replace('\0', "");
    }
    let (cow, _, _) = encoding_rs::GBK.decode(raw);
    cow.replace('\0', "")
}

pub fn run_hidden_command(program: &str, args: &[&str], timeout: Duration) -> Option<CmdResult> {
    let mut cmd = Command::new(program);
    cmd.args(args);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return None,
    };

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                let output = child.wait_with_output().ok()?;
                return Some(CmdResult {
                    code: output.status.code().unwrap_or(-1),
                    stdout: decode_command_output(&output.stdout),
                    stderr: decode_command_output(&output.stderr),
                });
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => return None,
        }
    }
}

pub fn choose_machine_name(channel: &str, persisted_name: Option<&str>, legacy_owned: bool) -> String {
    if owned_machine(persisted_name, channel) {
        return persisted_name.unwrap().to_string();
    }
    if channel == "dev" {
        return DEV.to_string();
    }
    if persisted_name == Some(LEGACY) || legacy_owned {
        return LEGACY.to_string();
    }
    STABLE.to_string()
}

pub fn host_path_to_wsl(host_path: &Path) -> Result<String, String> {
    let abs = resolve_real_path(host_path);
    let s = abs.to_string_lossy();
    let bytes = s.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let drive = (bytes[0] as char).to_ascii_lowercase();
        let rest = s[2..].replace('\\', "/");
        let tail = rest.trim_start_matches('/');
        return Ok(format!("/mnt/{}/{}", drive, tail));
    }
    Err("Only local absolute drive paths are supported".to_string())
}

pub fn publish_runtime_state(kind: &str, state: &Value) {
    let payload = json!({ "kind": kind, "state": state });
    println!("PRIMIGENIUS_RUNTIME_STATE={}", payload);
    let _ = std::io::stdout().flush();
}

pub struct PodmanManager {
    pub app_install_dir: PathBuf,
    pub podman_dir: PathBuf,
    pub runtime_channel: String,
    pub podman_config_dir: PathBuf,
    pub machine_runtime_config: PathBuf,
    podman_data_dir: Mutex<PathBuf>,
    machine_name: Mutex<String>,
    wsl_distro_name: Mutex<String>,
    selection_reason: Mutex<String>,
    runtime_selection_error: Mutex<String>,
    runtime_provisioning_pending: AtomicBool,
    runtime_fresh: AtomicBool,
    pub wsl_storage_missing: AtomicBool,
    wsl_default_repair_pending: AtomicBool,
    wsl_distro_error: Mutex<String>,
    wsl_distro_cache: Mutex<Option<(bool, Instant)>>,
    pub(crate) engine_ready_cache: Mutex<Option<(bool, Instant)>>,
    connection_state: Mutex<String>,
    service_failures: Mutex<u32>,
    service_retry_after: Mutex<Option<Instant>>,
    pub runtime_desired: AtomicBool,
    pub setup_running: AtomicBool,
    pub async_setup_running: AtomicBool,
    wsl_service_started: AtomicBool,
    pub runtime: Arc<EmbeddedRuntime>,
    service_lock: tokio::sync::Mutex<()>,
    probe_lock: tokio::sync::Mutex<()>,
    setup_lock: tokio::sync::Mutex<()>,
    log_fn: Arc<dyn Fn(&str) + Send + Sync>,
}

impl PodmanManager {
    pub fn new(
        app_install_dir: PathBuf,
        channel_override: Option<String>,
        log_fn: Arc<dyn Fn(&str) + Send + Sync>,
    ) -> Arc<Self> {
        let paths = AppPaths::for_root(app_install_dir.clone(), None);
        let runtime_channel = channel_override.unwrap_or_else(|| {
            std::env::var("PRIMIGENIUS_CHANNEL")
                .ok()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| matches!(s.as_str(), "stable" | "dev"))
                .unwrap_or(paths.runtime_channel)
        });

        let data_dir_name = if runtime_channel == "dev" {
            "podman-data-dev"
        } else {
            "podman-data"
        };
        let config_dir_name = if runtime_channel == "dev" {
            "podman-config-dev"
        } else {
            "podman-config"
        };
        let podman_config_dir = app_install_dir.join(config_dir_name);
        let machine_runtime_config = podman_config_dir.join(MACHINE_RUNTIME_CONFIG);
        let default_data = app_install_dir.join(data_dir_name);
        let initial_data_dir =
            load_persisted_data_dir(&machine_runtime_config, &runtime_channel, &default_data);

        let plan = select_runtime(&runtime_channel, &initial_data_dir, &machine_runtime_config, None);
        let sel_err = plan.error.clone();
        let chosen_data_dir = if sel_err.is_empty() {
            PathBuf::from(&plan.data_dir)
        } else {
            initial_data_dir
        };
        let mname = plan.machine.clone();
        let wsl_name = distro_name(&mname);

        let runtime = EmbeddedRuntime::new(&app_install_dir, &runtime_channel);
        if !sel_err.is_empty() {
            *runtime.last_error.lock().unwrap() = sel_err.clone();
        }

        let mgr = Arc::new(Self {
            app_install_dir: app_install_dir.clone(),
            podman_dir: app_install_dir.join("podman"),
            runtime_channel,
            podman_config_dir,
            machine_runtime_config,
            podman_data_dir: Mutex::new(chosen_data_dir),
            machine_name: Mutex::new(mname),
            wsl_distro_name: Mutex::new(wsl_name),
            selection_reason: Mutex::new(plan.reason),
            runtime_selection_error: Mutex::new(sel_err.clone()),
            runtime_provisioning_pending: AtomicBool::new(plan.pending),
            runtime_fresh: AtomicBool::new(plan.fresh),
            wsl_storage_missing: AtomicBool::new(!sel_err.is_empty()),
            wsl_default_repair_pending: AtomicBool::new(false),
            wsl_distro_error: Mutex::new(String::new()),
            wsl_distro_cache: Mutex::new(None),
            engine_ready_cache: Mutex::new(None),
            connection_state: Mutex::new(if sel_err.is_empty() {
                "stopped".to_string()
            } else {
                "attention".to_string()
            }),
            service_failures: Mutex::new(0),
            service_retry_after: Mutex::new(None),
            runtime_desired: AtomicBool::new(false),
            setup_running: AtomicBool::new(false),
            async_setup_running: AtomicBool::new(false),
            wsl_service_started: AtomicBool::new(false),
            runtime,
            service_lock: tokio::sync::Mutex::new(()),
            probe_lock: tokio::sync::Mutex::new(()),
            setup_lock: tokio::sync::Mutex::new(()),
            log_fn,
        });

        if sel_err.is_empty() {
            mgr.ensure_base_config_files();
            mgr.persist_machine_selection();
        }
        mgr
    }

    pub fn engine_client(&self) -> OwnedEngineClient {
        self.runtime.client()
    }

    pub fn podman_data_dir(&self) -> PathBuf {
        self.podman_data_dir.lock().unwrap().clone()
    }

    pub fn machine_name(&self) -> String {
        self.machine_name.lock().unwrap().clone()
    }

    pub fn wsl_distro_name(&self) -> String {
        self.wsl_distro_name.lock().unwrap().clone()
    }

    pub fn runtime_last_error(&self) -> String {
        self.runtime.last_error.lock().unwrap().clone()
    }

    pub fn connection_state(&self) -> String {
        self.connection_state.lock().unwrap().clone()
    }

    pub fn runtime_status(&self) -> Value {
        let state = self.connection_state.lock().unwrap().clone();
        let retry_secs = self
            .service_retry_after
            .lock()
            .unwrap()
            .and_then(|t| t.checked_duration_since(Instant::now()))
            .map(|d| (d.as_secs_f64() * 10.0).round() / 10.0)
            .unwrap_or(0.0);
        self.runtime.status_json(
            &state,
            self.wsl_storage_missing.load(Ordering::SeqCst),
            retry_secs,
        )
    }

    fn set_connection_state(&self, new_state: &str) {
        let changed = {
            let mut guard = self.connection_state.lock().unwrap();
            if *guard != new_state {
                *guard = new_state.to_string();
                true
            } else {
                false
            }
        };
        if changed {
            let status = self.runtime_status();
            publish_runtime_state("engine", &status);
            if status.get("engine_ready").and_then(Value::as_bool) == Some(true) {
                (self.log_fn)("[RUNTIME] Runtime engine is ready!");
            }
        }
    }

    fn ensure_base_config_files(&self) {
        let _ = fs::create_dir_all(&self.podman_config_dir);
        let data_dir = self.podman_data_dir();
        let _ = fs::create_dir_all(&data_dir);
        let containers_dir = self.podman_config_dir.join("containers");
        let _ = fs::create_dir_all(&containers_dir);
        let cconf = containers_dir.join("containers.conf");
        if !cconf.exists() {
            let _ = fs::write(&cconf, DEFAULT_CONTAINERS_CONF);
        }
        let sconf = self.podman_config_dir.join("storage.conf");
        if !sconf.exists() {
            let _ = fs::write(&sconf, "[storage]\ndriver = \"overlay\"\n");
        }
    }

    fn persist_machine_selection(&self) {
        if !self.runtime_selection_error.lock().unwrap().is_empty() {
            return;
        }
        let mname = self.machine_name();
        let wname = self.wsl_distro_name();
        let data_dir_str = self.podman_data_dir().to_string_lossy().into_owned();
        let reason = self.selection_reason.lock().unwrap().clone();
        let pending = self.runtime_provisioning_pending.load(Ordering::SeqCst);

        let mut payload = json!({
            "schema_version": 1,
            "channel": self.runtime_channel,
            "machine_name": mname,
            "wsl_distro_name": wname,
            "selection_reason": reason,
            "provisioning_pending": pending,
            "api_port": Value::Null,
            "data_dir": data_dir_str,
        });

        if self.machine_runtime_config.is_file() {
            if let Ok(raw) = fs::read_to_string(&self.machine_runtime_config) {
                if let Ok(prev) = serde_json::from_str::<Value>(&raw) {
                    if let Some(obj) = payload.as_object_mut() {
                        for key in ["requested_resources", "resource_scope"] {
                            if let Some(v) = prev.get(key) {
                                obj.insert(key.into(), v.clone());
                            }
                        }
                        let mut history = prev
                            .get("selection_history")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        if prev.get("machine_name").and_then(Value::as_str) != Some(&mname)
                            || prev.get("data_dir").and_then(Value::as_str) != Some(&data_dir_str)
                        {
                            history.push(json!({
                                "machine_name": prev.get("machine_name").cloned().unwrap_or(Value::Null),
                                "wsl_distro_name": prev.get("wsl_distro_name").cloned().unwrap_or(Value::Null),
                                "data_dir": prev.get("data_dir").cloned().unwrap_or(Value::Null),
                                "selection_reason": prev.get("selection_reason").cloned().unwrap_or(Value::Null),
                            }));
                        }
                        if !history.is_empty() {
                            let start = history.len().saturating_sub(8);
                            obj.insert("selection_history".into(), Value::Array(history[start..].to_vec()));
                        }
                    }
                    if self.runtime_fresh.load(Ordering::SeqCst) && prev != payload {
                        let archive_dir = self.podman_config_dir.join("registration-recovery");
                        let _ = fs::create_dir_all(&archive_dir);
                        let ts = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.as_nanos())
                            .unwrap_or(0);
                        let archive = archive_dir.join(format!("selection-{}.json", ts));
                        if let Ok(txt) = serde_json::to_string_pretty(&prev) {
                            let _ = fs::write(archive, txt);
                        }
                    }
                }
            }
        }

        let _ = fs::create_dir_all(&self.podman_config_dir);
        let tmp = self.machine_runtime_config.with_extension("json.tmp");
        if let Ok(txt) = serde_json::to_string_pretty(&payload) {
            if fs::write(&tmp, format!("{}\n", txt)).is_ok() {
                if fs::rename(&tmp, &self.machine_runtime_config).is_ok() {
                    self.runtime_fresh.store(false, Ordering::SeqCst);
                } else {
                    let _ = fs::remove_file(&tmp);
                }
            }
        }
    }

    pub fn run_host_command(&self, args: &[&str], timeout: Duration) -> Option<CmdResult> {
        if args.is_empty() {
            return None;
        }
        run_hidden_command(args[0], &args[1..], timeout)
    }

    pub fn run_wsl(&self, cmd_str: &str, timeout: Duration) -> Option<CmdResult> {
        if !cfg!(windows) {
            return None;
        }
        let dname = self.wsl_distro_name();
        run_hidden_command(
            "wsl",
            &["-d", &dname, "-u", "root", "--exec", "/bin/bash", "-c", cmd_str],
            timeout,
        )
    }

    pub fn run_podman(&self, args: &[&str], timeout: Duration) -> Option<CmdResult> {
        let dname = self.wsl_distro_name();
        let mut full = vec!["-d", dname.as_str(), "-u", "root", "--exec", "podman"];
        full.extend_from_slice(args);
        run_hidden_command("wsl.exe", &full, timeout)
    }

    pub fn is_podman_available(&self) -> bool {
        self.runtime.available()
    }

    pub fn get_podman_version(&self) -> Option<String> {
        if let Some(v) = self
            .runtime
            .engine_info
            .lock()
            .unwrap()
            .get("version")
            .and_then(Value::as_str)
            .map(ToString::to_string)
        {
            if !v.is_empty() {
                return Some(v);
            }
        }
        self.runtime
            .manifest()
            .ok()
            .and_then(|m| m.get("podman_version").and_then(Value::as_str).map(ToString::to_string))
    }

    pub fn is_wsl_distro_registered(&self) -> bool {
        if !cfg!(windows) {
            return false;
        }
        let target = self.wsl_distro_name();
        if read_registrations()
            .iter()
            .any(|e| e.name.as_deref() == Some(target.as_str()))
        {
            return true;
        }
        if let Some(res) = self.run_host_command(&["wsl", "--list", "--quiet"], Duration::from_secs(8)) {
            if res.code == 0 {
                return res
                    .stdout
                    .lines()
                    .map(|l| l.replace('\0', "").trim().trim_start_matches('*').trim().to_string())
                    .any(|n| n == target);
            }
        }
        false
    }

    pub fn machine_exists(&self) -> bool {
        self.is_wsl_distro_registered()
    }

    fn cached_engine_ready(&self) -> Option<bool> {
        const ENGINE_READY_TRUE_TTL: Duration = Duration::from_secs(3);
        const ENGINE_READY_FALSE_TTL: Duration = Duration::from_secs(1);
        let now = Instant::now();
        if self.connection_state() == "backoff" {
            if let Some(until) = *self.service_retry_after.lock().unwrap() {
                if now < until {
                    return Some(false);
                }
            }
        }
        if let Some((val, ts)) = *self.engine_ready_cache.lock().unwrap() {
            let ttl = if val {
                ENGINE_READY_TRUE_TTL
            } else {
                ENGINE_READY_FALSE_TTL
            };
            if now.saturating_duration_since(ts) < ttl {
                return Some(val);
            }
        }
        None
    }

    pub async fn is_engine_ready(&self) -> bool {
        if let Some(val) = self.cached_engine_ready() {
            if val {
                self.wsl_service_started.store(true, Ordering::SeqCst);
                self.set_connection_state("ready");
            }
            return val;
        }
        if self.setup_running.load(Ordering::SeqCst) || self.service_lock.try_lock().is_err() {
            return self
                .engine_ready_cache
                .lock()
                .unwrap()
                .map(|(v, _)| v)
                .unwrap_or(false);
        }
        let _probe_guard = self.probe_lock.lock().await;
        if let Some(val) = self.cached_engine_ready() {
            if val {
                self.wsl_service_started.store(true, Ordering::SeqCst);
                self.set_connection_state("ready");
            }
            return val;
        }
        if self.setup_running.load(Ordering::SeqCst) || self.service_lock.try_lock().is_err() {
            return self
                .engine_ready_cache
                .lock()
                .unwrap()
                .map(|(v, _)| v)
                .unwrap_or(false);
        }
        self.run_engine_ping().await
    }

    async fn probe_engine_ready_locked(&self) -> bool {
        if let Some(val) = self.cached_engine_ready() {
            if val {
                self.wsl_service_started.store(true, Ordering::SeqCst);
                self.set_connection_state("ready");
            }
            return val;
        }
        self.run_engine_ping().await
    }

    async fn run_engine_ping(&self) -> bool {
        if self.runtime.ping(RUNTIME_PROBE_TIMEOUT).await {
            self.wsl_service_started.store(true, Ordering::SeqCst);
            *self.engine_ready_cache.lock().unwrap() = Some((true, Instant::now()));
            self.set_connection_state("ready");
            return true;
        }
        self.wsl_service_started.store(false, Ordering::SeqCst);
        *self.engine_ready_cache.lock().unwrap() = Some((false, Instant::now()));
        if self.connection_state() == "ready" {
            self.set_connection_state("degraded");
        }
        false
    }

    fn mark_service_ready(&self) {
        self.wsl_service_started.store(true, Ordering::SeqCst);
        self.wsl_storage_missing.store(false, Ordering::SeqCst);
        *self.service_failures.lock().unwrap() = 0;
        *self.service_retry_after.lock().unwrap() = None;
        *self.engine_ready_cache.lock().unwrap() = Some((true, Instant::now()));
        self.set_connection_state("ready");
    }

    fn mark_service_failed(&self) {
        self.wsl_service_started.store(false, Ordering::SeqCst);
        let failures = {
            let mut f = self.service_failures.lock().unwrap();
            *f = (*f + 1).min(8);
            *f
        };
        let delay = (3.0f64 * (2.0f64.powi((failures as i32) - 1))).min(60.0);
        *self.service_retry_after.lock().unwrap() = Some(Instant::now() + Duration::from_secs_f64(delay));
        *self.engine_ready_cache.lock().unwrap() = Some((false, Instant::now()));
        self.set_connection_state("backoff");
    }

    pub async fn start_wsl_podman_service(&self, force: bool) -> bool {
        let _guard = self.service_lock.lock().await;
        self.runtime_desired.store(true, Ordering::SeqCst);
        self.start_wsl_podman_service_locked(force).await
    }

    async fn start_wsl_podman_service_locked(&self, force: bool) -> bool {
        if !self.runtime_selection_error.lock().unwrap().is_empty()
            || self.wsl_storage_missing.load(Ordering::SeqCst)
        {
            self.set_connection_state("attention");
            return false;
        }
        if self.runtime.migration_blocked.load(Ordering::SeqCst) {
            self.set_connection_state("attention");
            return false;
        }
        if self.runtime_provisioning_pending.load(Ordering::SeqCst) {
            self.set_connection_state("starting");
            return false;
        }
        if !force {
            if let Some(until) = *self.service_retry_after.lock().unwrap() {
                if Instant::now() < until {
                    return false;
                }
            }
        }
        if self.probe_engine_ready_locked().await {
            self.mark_service_ready();
            return true;
        }
        let prev = self.connection_state();
        let recovering = *self.service_failures.lock().unwrap() > 0
            || matches!(prev.as_str(), "ready" | "degraded" | "backoff" | "recovering");
        self.set_connection_state(if recovering { "recovering" } else { "starting" });

        if self.start_runtime_bridge().await {
            self.mark_service_ready();
            return true;
        }
        self.mark_service_failed();
        false
    }

    async fn start_runtime_bridge(&self) -> bool {
        let timeout = Duration::from_secs(40);
        let mut deadline = Instant::now() + timeout;
        if self.runtime.ping(RUNTIME_PROBE_TIMEOUT).await {
            return true;
        }
        self.runtime.stop_bridge();
        let manifest = match self.runtime.validate() {
            Ok(m) => m,
            Err(e) => {
                *self.runtime.last_error.lock().unwrap() = e;
                return false;
            }
        };

        let dname = self.wsl_distro_name();
        let rt_c = Arc::clone(&self.runtime);
        let manifest_c = manifest.clone();
        let mig_res = tokio::task::spawn_blocking(move || {
            rt_c.maybe_migrate_blocking(
                |cmd, to| {
                    run_hidden_command(
                        "wsl",
                        &["-d", &dname, "-u", "root", "--exec", "/bin/bash", "-c", cmd],
                        to,
                    )
                    .map(|r| (r.code, r.stdout, r.stderr))
                },
                &manifest_c,
                &host_path_to_wsl,
            )
        })
        .await;

        match mig_res {
            Ok(Ok(reset_deadline)) => {
                if reset_deadline {
                    deadline = Instant::now() + timeout;
                }
            }
            Ok(Err(e)) => {
                *self.runtime.last_error.lock().unwrap() = e;
                return false;
            }
            Err(e) => {
                *self.runtime.last_error.lock().unwrap() = e.to_string();
                return false;
            }
        }

        let helper_wsl = match host_path_to_wsl(&self.runtime.bundle.join("primigenius-bridge-linux")) {
            Ok(p) => p,
            Err(e) => {
                *self.runtime.last_error.lock().unwrap() = e;
                return false;
            }
        };
        let engine_wsl = match host_path_to_wsl(&self.runtime.bundle.join("primigenius-engine")) {
            Ok(p) => p,
            Err(e) => {
                *self.runtime.last_error.lock().unwrap() = e;
                return false;
            }
        };

        let dname = self.wsl_distro_name();
        let data_dir = self.podman_data_dir();
        if let Err(e) = self
            .runtime
            .launch_bridge_process(&dname, &data_dir, &helper_wsl, &engine_wsl)
        {
            *self.runtime.last_error.lock().unwrap() = e;
            return false;
        }

        while Instant::now() < deadline {
            if self.runtime.ping(RUNTIME_PROBE_TIMEOUT).await {
                return true;
            }
            if self.runtime.bridge_has_exited() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        self.runtime.stop_bridge();
        false
    }

    pub async fn stop_wsl_podman_service(&self) {
        let _guard = self.service_lock.lock().await;
        self.runtime_desired.store(false, Ordering::SeqCst);
        self.runtime.stop().await;
        self.wsl_service_started.store(false, Ordering::SeqCst);
        *self.engine_ready_cache.lock().unwrap() = Some((false, Instant::now()));
        self.set_connection_state("stopped");
    }

    fn prepare_wsl_registration(&self) -> bool {
        if !cfg!(windows) {
            return true;
        }
        let has_err = !self.runtime_selection_error.lock().unwrap().is_empty()
            || self.wsl_storage_missing.load(Ordering::SeqCst);
        if has_err {
            let alive = self
                .runtime
                .process
                .lock()
                .unwrap()
                .as_mut()
                .and_then(|c| c.try_wait().ok())
                .map(|opt| opt.is_none())
                .unwrap_or(false);
            if alive {
                return false;
            }
            let data_dir = self.podman_data_dir();
            let plan = select_runtime(
                &self.runtime_channel,
                &data_dir,
                &self.machine_runtime_config,
                None,
            );
            *self.runtime_selection_error.lock().unwrap() = plan.error.clone();
            if !plan.error.is_empty() {
                *self.runtime.last_error.lock().unwrap() = plan.error;
                self.wsl_storage_missing.store(true, Ordering::SeqCst);
                self.set_connection_state("attention");
                return false;
            }
            *self.podman_data_dir.lock().unwrap() = PathBuf::from(&plan.data_dir);
            *self.machine_name.lock().unwrap() = plan.machine.clone();
            *self.wsl_distro_name.lock().unwrap() = distro_name(&plan.machine);
            *self.selection_reason.lock().unwrap() = plan.reason;
            self.runtime_provisioning_pending.store(plan.pending, Ordering::SeqCst);
            self.runtime_fresh.store(plan.fresh, Ordering::SeqCst);
            self.wsl_storage_missing.store(false, Ordering::SeqCst);
            self.runtime.last_error.lock().unwrap().clear();
            self.ensure_base_config_files();
            self.persist_machine_selection();
        }

        let wname = self.wsl_distro_name();
        let data_dir = self.podman_data_dir();
        let pending = self.runtime_provisioning_pending.load(Ordering::SeqCst);
        match repair_registration(&wname, &data_dir, &self.podman_config_dir, pending) {
            Ok(Some(res)) => {
                self.wsl_default_repair_pending.store(res.was_default, Ordering::SeqCst);
                *self.wsl_distro_cache.lock().unwrap() = None;
                (self.log_fn)(&format!(
                    "[RuntimeManager] Recovered malformed WSL registration ({}); backup: {}",
                    res.action, res.archive
                ));
                true
            }
            Ok(None) => true,
            Err(e) => {
                self.wsl_storage_missing.store(true, Ordering::SeqCst);
                *self.runtime.last_error.lock().unwrap() =
                    format!("WSL registration recovery needs attention: {}", e);
                self.set_connection_state("attention");
                false
            }
        }
    }

    fn check_wsl_distro_functional(&self, force: bool, timeout: Duration) -> bool {
        if !force {
            if let Some((val, ts)) = *self.wsl_distro_cache.lock().unwrap() {
                let ttl = if val { Duration::from_secs(30) } else { Duration::from_secs(2) };
                if ts.elapsed() < ttl {
                    return val;
                }
            }
        }
        if !self.is_wsl_distro_registered() {
            let err = format!("WSL distribution is not registered: {}", self.wsl_distro_name());
            *self.wsl_distro_error.lock().unwrap() = err;
            *self.wsl_distro_cache.lock().unwrap() = Some((false, Instant::now()));
            return false;
        }
        let dname = self.wsl_distro_name();
        let deadline = Instant::now() + timeout;
        let mut check = None;
        while Instant::now() < deadline {
            let rem = deadline.saturating_duration_since(Instant::now());
            let probe = rem.min(Duration::from_secs(6));
            let res = self.run_host_command(&["wsl", "-d", &dname, "--", "echo", "DISTRO_OK"], probe);
            if res.is_some() {
                check = res;
                break;
            }
        }
        if let Some(ref res) = check {
            if res.code == 0 && res.stdout.contains("DISTRO_OK") {
                self.wsl_storage_missing.store(false, Ordering::SeqCst);
                self.wsl_distro_error.lock().unwrap().clear();
                *self.wsl_distro_cache.lock().unwrap() = Some((true, Instant::now()));
                return true;
            }
        }
        let detail = check
            .map(|r| {
                if !r.stderr.trim().is_empty() {
                    r.stderr.trim().to_string()
                } else {
                    r.stdout.trim().to_string()
                }
            })
            .unwrap_or_else(|| format!("WSL startup did not respond within {}s", timeout.as_secs()));
        let storage_missing = detail.contains("ERROR_PATH_NOT_FOUND")
            && (detail.contains("MountDisk") || detail.to_ascii_lowercase().contains(".vhdx"));
        self.wsl_storage_missing.store(storage_missing, Ordering::SeqCst);
        let mut msg = format!("WSL startup failed for {}: {}", dname, detail);
        if storage_missing {
            msg.push_str("\nThe registered WSL disk or storage path is missing. Restore the original data and retry.");
        }
        *self.wsl_distro_error.lock().unwrap() = msg;
        *self.wsl_distro_cache.lock().unwrap() = Some((false, Instant::now()));
        false
    }

    pub async fn auto_setup(self: &Arc<Self>) -> (bool, String) {
        if self.setup_running.swap(true, Ordering::SeqCst) {
            return (true, "Setup already in progress".to_string());
        }
        let _guard = self.setup_lock.lock().await;
        let res = self.auto_setup_impl().await;
        self.setup_running.store(false, Ordering::SeqCst);
        res
    }

    async fn auto_setup_impl(self: &Arc<Self>) -> (bool, String) {
        self.runtime.migration_blocked.store(false, Ordering::SeqCst);
        if !self.is_podman_available() {
            self.set_connection_state("attention");
            return (false, self.runtime_last_error());
        }
        if self.is_engine_ready().await {
            return (true, "Embedded runtime ready".to_string());
        }
        let prev = self.connection_state();
        let next = if matches!(prev.as_str(), "ready" | "degraded" | "backoff" | "recovering") {
            "recovering"
        } else {
            "starting"
        };
        self.set_connection_state(next);

        let mgr_c = Arc::clone(self);
        let prep_ok = tokio::task::spawn_blocking(move || mgr_c.prepare_wsl_registration())
            .await
            .unwrap_or(false);
        if !prep_ok {
            return (false, self.runtime_last_error());
        }

        let mgr_r = Arc::clone(self);
        let registered = tokio::task::spawn_blocking(move || mgr_r.is_wsl_distro_registered())
            .await
            .unwrap_or(false);
        if registered {
            let mgr_f = Arc::clone(self);
            let func_ok = tokio::task::spawn_blocking(move || {
                mgr_f.check_wsl_distro_functional(false, Duration::from_secs(45))
            })
            .await
            .unwrap_or(false);
            if !func_ok {
                let err = {
                    let e = self.wsl_distro_error.lock().unwrap().clone();
                    if e.is_empty() {
                        "Existing WSL environment is unavailable.".to_string()
                    } else {
                        e
                    }
                } + " No distribution was reset or recreated during this startup attempt.";
                *self.runtime.last_error.lock().unwrap() = err.clone();
                let st = if self.wsl_storage_missing.load(Ordering::SeqCst) {
                    "attention"
                } else {
                    "recovery_failed"
                };
                self.set_connection_state(st);
                return (false, err);
            }
        } else {
            let (ok, msg) = self.machine_init(2, 4096, 60, "", false).await;
            if !ok {
                return (false, msg);
            }
        }

        let ok = self.start_wsl_podman_service(false).await;
        let msg = if ok {
            "Embedded runtime ready".to_string()
        } else {
            self.runtime_last_error()
        };
        (ok, msg)
    }

    pub async fn machine_status(self: &Arc<Self>) -> Value {
        let mgr_c = Arc::clone(self);
        let exists = tokio::task::spawn_blocking(move || mgr_c.is_wsl_distro_registered())
            .await
            .unwrap_or(false);
        let ready = if exists {
            self.is_engine_ready().await
        } else {
            false
        };
        let machines = if exists {
            vec![json!({ "Name": self.machine_name(), "Running": ready })]
        } else {
            Vec::new()
        };
        json!({
            "status": "success",
            "machines": machines,
            "running": ready,
            "count": usize::from(exists),
            "source": "embedded-runtime",
            "runtime": self.runtime_status(),
        })
    }

    fn try_enable_sparse_on_new_distro(&self, dname: &str) {
        #[cfg(windows)]
        {
            let mut r = self.run_host_command(
                &["wsl.exe", "--manage", dname, "--set-sparse", "true"],
                Duration::from_secs(30),
            );
            let detail = r
                .as_ref()
                .map(|o| format!("{}{}", o.stderr, o.stdout))
                .unwrap_or_default();
            if r.as_ref().map(|o| o.code != 0).unwrap_or(true) && detail.contains("--allow-unsafe") {
                r = self.run_host_command(
                    &["wsl.exe", "--manage", dname, "--set-sparse", "true", "--allow-unsafe"],
                    Duration::from_secs(30),
                );
            }
            match r {
                Some(o) if o.code == 0 => {
                    (self.log_fn)(
                        "[RuntimeManager] Enabled WSL sparse VHDX mode on newly imported distribution.",
                    );
                }
                Some(o) => {
                    let msg = if !o.stderr.trim().is_empty() {
                        o.stderr.trim()
                    } else {
                        o.stdout.trim()
                    };
                    (self.log_fn)(&format!(
                        "[RuntimeManager] Note: skipped automatic sparse VHDX on newly imported distribution ({}).",
                        msg
                    ));
                }
                None => {
                    (self.log_fn)(
                        "[RuntimeManager] Note: skipped automatic sparse VHDX on newly imported distribution (timed out).",
                    );
                }
            }
        }
        #[cfg(not(windows))]
        {
            let _ = dname;
        }
    }

    pub async fn machine_init(
        self: &Arc<Self>,
        cpus: u64,
        memory: u64,
        disk_size: u64,
        name: &str,
        _skip_wsl_check: bool,
    ) -> (bool, String) {
        if !name.is_empty() && name != self.machine_name() {
            return (false, "Only the owned environment can be initialized".to_string());
        }
        let mgr_c = Arc::clone(self);
        let name_owned = name.to_string();
        let res = tokio::task::spawn_blocking(move || -> (bool, String) {
            if !mgr_c.prepare_wsl_registration() {
                return (false, mgr_c.runtime_last_error());
            }
            if mgr_c.is_wsl_distro_registered() {
                if mgr_c.check_wsl_distro_functional(true, Duration::from_secs(45)) {
                    mgr_c.runtime_provisioning_pending.store(false, Ordering::SeqCst);
                    mgr_c.persist_machine_selection();
                    return (true, "Existing environment preserved".to_string());
                }
                let err = mgr_c.wsl_distro_error.lock().unwrap().clone();
                *mgr_c.runtime.last_error.lock().unwrap() = err.clone();
                mgr_c.set_connection_state("attention");
                return (false, err);
            }
            let manifest = match mgr_c.runtime.validate() {
                Ok(m) => m,
                Err(e) => return (false, e),
            };
            let archive = mgr_c.runtime.bundle.join("rootfs.tar.gz");
            let expected = manifest
                .get("files")
                .and_then(|f| f.get("rootfs.tar.gz"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if expected.is_empty() || !archive.is_file() {
                return (false, "The verified initial runtime image is missing from this build".to_string());
            }
            match sha256_file_hex(&archive) {
                Ok(act) if act == expected => {}
                Ok(_) => return (false, "Runtime rootfs checksum mismatch".to_string()),
                Err(e) => return (false, e),
            }
            let target = mgr_c.podman_data_dir().join("machine").join("wsldist");
            if target.is_dir()
                && fs::read_dir(&target)
                    .map(|mut it| it.next().is_some())
                    .unwrap_or(false)
            {
                return (false, "Existing unregistered runtime data was preserved; choose recovery".to_string());
            }
            if let Err(e) = fs::create_dir_all(&target) {
                return (false, e.to_string());
            }
            let dname = mgr_c.wsl_distro_name();
            let t_str = target.to_string_lossy().into_owned();
            let a_str = archive.to_string_lossy().into_owned();
            let imp = mgr_c.run_host_command(
                &["wsl.exe", "--import", &dname, &t_str, &a_str, "--version", "2"],
                Duration::from_secs(600),
            );
            *mgr_c.wsl_distro_cache.lock().unwrap() = None;
            match imp {
                Some(o) if o.code == 0 => {}
                Some(o) => {
                    let msg = if !o.stderr.trim().is_empty() {
                        o.stderr
                    } else {
                        "WSL import failed; partial data was preserved".to_string()
                    };
                    return (false, msg);
                }
                None => return (false, "WSL import timed out".to_string()),
            }
            mgr_c.try_enable_sparse_on_new_distro(&dname);
            mgr_c.runtime_provisioning_pending.store(false, Ordering::SeqCst);
            mgr_c.persist_machine_selection();
            if let Ok(raw) = fs::read_to_string(&mgr_c.machine_runtime_config) {
                if let Ok(mut settings) = serde_json::from_str::<Value>(&raw) {
                    if let Some(obj) = settings.as_object_mut() {
                        obj.insert(
                            "requested_resources".into(),
                            json!({ "cpus": cpus, "memory": memory, "disk_size": disk_size }),
                        );
                        obj.insert(
                            "resource_scope".into(),
                            Value::String("WSL CPU and memory limits are VM-wide; no global configuration was modified".to_string()),
                        );
                        if let Ok(txt) = serde_json::to_string_pretty(&settings) {
                            let _ = fs::write(&mgr_c.machine_runtime_config, txt);
                        }
                    }
                }
            }
            let _ = name_owned;
            (true, "Embedded runtime initialized; requested resources saved. WSL global CPU/memory settings were preserved.".to_string())
        })
        .await;
        res.unwrap_or_else(|e| (false, e.to_string()))
    }

    pub async fn machine_start(self: &Arc<Self>, name: &str) -> (bool, String) {
        if !name.is_empty() && name != self.machine_name() {
            return (false, "The environment is not owned by this installation".to_string());
        }
        self.auto_setup().await
    }

    pub async fn machine_stop(&self, name: &str) -> (bool, String) {
        if !name.is_empty() && name != self.machine_name() {
            return (false, "The environment is not owned by this installation".to_string());
        }
        self.stop_wsl_podman_service().await;
        (self.log_fn)("[RuntimeManager] Runtime service stopped.");
        (true, "Runtime service stopped".to_string())
    }

    pub async fn machine_remove(self: &Arc<Self>, name: &str) -> (bool, String) {
        if !name.is_empty() && name != self.machine_name() {
            return (false, "The environment is not owned by this installation".to_string());
        }
        self.stop_wsl_podman_service().await;
        let dname = self.wsl_distro_name();
        let mgr_c = Arc::clone(self);
        let res = tokio::task::spawn_blocking(move || {
            let r = mgr_c.run_host_command(&["wsl.exe", "--unregister", &dname], Duration::from_secs(60));
            *mgr_c.wsl_distro_cache.lock().unwrap() = None;
            match r {
                Some(o) if o.code == 0 => (true, "Owned environment removed".to_string()),
                Some(o) => (false, if !o.stderr.trim().is_empty() { o.stderr } else { "Unable to remove the owned environment".to_string() }),
                None => (false, "Unable to remove the owned environment".to_string()),
            }
        })
        .await;
        res.unwrap_or_else(|e| (false, e.to_string()))
    }

    pub async fn machine_reset(
        self: &Arc<Self>,
        cpus: u64,
        memory: u64,
        disk_size: u64,
        name: &str,
    ) -> (bool, String) {
        let (ok, msg) = self.machine_remove(name).await;
        if !ok {
            return (false, msg);
        }
        let (ok2, msg2) = self.machine_init(cpus, memory, disk_size, name, false).await;
        if !ok2 {
            return (false, format!("Init after remove failed: {}", msg2));
        }
        let (ok3, msg3) = self.machine_start(name).await;
        if !ok3 {
            return (false, format!("Start after init failed: {}", msg3));
        }
        (true, "Runtime reset successfully".to_string())
    }

    pub fn get_configured_mirrors(&self, include_defaults: bool) -> Vec<String> {
        let defaults: Vec<String> = DEFAULT_DOCKERHUB_MIRRORS.iter().map(|s| (*s).to_string()).collect();
        let config_path = self.podman_config_dir.join("containers").join("containers.conf");
        let Ok(content) = fs::read_to_string(config_path) else {
            return if include_defaults { defaults } else { Vec::new() };
        };
        let mut in_mirrors = false;
        let mut mirrors = Vec::new();
        for line in content.lines() {
            let stripped = line.trim();
            if stripped.starts_with("registry-mirrors") {
                in_mirrors = true;
                continue;
            }
            if stripped.starts_with('[') || stripped.starts_with("helper_") {
                in_mirrors = false;
                continue;
            }
            if in_mirrors && stripped.starts_with('"') {
                let m = stripped
                    .trim_matches(|c| c == '"' || c == ',' || c == ' ')
                    .strip_prefix("https://")
                    .unwrap_or_else(|| stripped.trim_matches(|c| c == '"' || c == ',' || c == ' '))
                    .strip_prefix("http://")
                    .unwrap_or_else(|| {
                        stripped
                            .trim_matches(|c| c == '"' || c == ',' || c == ' ')
                            .strip_prefix("https://")
                            .unwrap_or(stripped.trim_matches(|c| c == '"' || c == ',' || c == ' '))
                    })
                    .trim_end_matches('/')
                    .to_string();
                let lower = m.to_ascii_lowercase();
                if !m.is_empty()
                    && m.contains('.')
                    && !RETIRED_DOCKERHUB_MIRRORS.contains(&lower.as_str())
                    && !lower.starts_with("e:")
                    && !lower.starts_with("c:")
                    && !lower.starts_with("d:")
                    && !lower.starts_with(r"\\")
                {
                    mirrors.push(m);
                }
            }
            if stripped == "]" {
                in_mirrors = false;
            }
        }
        if !mirrors.is_empty() {
            mirrors
        } else if include_defaults {
            defaults
        } else {
            Vec::new()
        }
    }

    pub fn read_config(&self) -> (String, String) {
        let p = self.podman_config_dir.join("containers").join("containers.conf");
        let content = fs::read_to_string(&p).unwrap_or_else(|_| DEFAULT_CONTAINERS_CONF.to_string());
        (content, p.to_string_lossy().into_owned())
    }

    pub fn write_config(&self, config_str: &str) -> Result<String, String> {
        let dir = self.podman_config_dir.join("containers");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let p = dir.join("containers.conf");
        fs::write(&p, config_str).map_err(|e| e.to_string())?;
        Ok(p.to_string_lossy().into_owned())
    }

    pub fn configure_mirror(&self, raw_mirrors: &[String]) -> Result<(), String> {
        let dir = self.podman_config_dir.join("containers");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let config_path = dir.join("containers.conf");

        let clean: Vec<String> = raw_mirrors
            .iter()
            .map(|m| {
                m.trim()
                    .strip_prefix("https://")
                    .unwrap_or(m.trim())
                    .strip_prefix("http://")
                    .unwrap_or_else(|| m.trim().strip_prefix("https://").unwrap_or(m.trim()))
                    .to_string()
            })
            .filter(|s| !s.is_empty())
            .collect();

        let mut lines = vec!["[containers]".to_string(), "".to_string(), "[engine]".to_string()];
        if !clean.is_empty() {
            lines.push("registry-mirrors = [".to_string());
            for (idx, m) in clean.iter().enumerate() {
                let comma = if idx + 1 < clean.len() { "," } else { "" };
                lines.push(format!("  \"{}\"{}", m, comma));
            }
            lines.push("]".to_string());
        }
        lines.push(String::new());
        lines.push("[machine]".to_string());
        lines.push(String::new());
        fs::write(&config_path, lines.join("\n")).map_err(|e| e.to_string())?;

        if self.wsl_service_started.load(Ordering::SeqCst) {
            self.write_wsl_registries_conf();
        }
        Ok(())
    }

    pub fn write_wsl_registries_conf(&self) {
        let docker_mirrors = self.get_configured_mirrors(false);
        let k8s_mirrors = [
            "k8s.m.daocloud.io",
            "k8s.mirrors.ustc.edu.cn",
            "k8s.nju.edu.cn",
            "k8s.mirrors.sjtug.sjtu.edu.cn",
        ];
        let gcr_mirrors = [
            "gcr.mirrors.ustc.edu.cn",
            "gcr.nju.edu.cn",
            "gcr.mirrors.sjtug.sjtu.edu.cn",
        ];
        let ghcr_mirrors = [
            "ghcr.mirrors.ustc.edu.cn",
            "ghcr.nju.edu.cn",
            "ghcr.mirrors.sjtug.sjtu.edu.cn",
        ];
        let quay_mirrors = [
            "quay.mirrors.ustc.edu.cn",
            "quay.nju.edu.cn",
            "quay.mirrors.sjtug.sjtu.edu.cn",
        ];

        let mut content = String::from("unqualified-search-registries = [\"docker.io\"]\n\n");
        let docker_refs: Vec<&str> = docker_mirrors.iter().map(String::as_str).collect();
        let sections: Vec<(&str, &[&str])> = vec![
            ("docker.io", &docker_refs),
            ("registry-1.docker.io", &docker_refs),
            ("index.docker.io", &docker_refs),
            ("k8s.gcr.io", &k8s_mirrors),
            ("registry.k8s.io", &k8s_mirrors),
            ("gcr.io", &gcr_mirrors),
            ("ghcr.io", &ghcr_mirrors),
            ("quay.io", &quay_mirrors),
        ];

        for (prefix, mirrors) in sections {
            content.push_str(&format!("[[registry]]\nprefix = \"{}\"\nlocation = \"{}\"\n", prefix, prefix));
            for m in mirrors {
                content.push_str(&format!("  [[registry.mirror]]\n  location = \"{}\"\n", m));
            }
            content.push('\n');
        }

        let reg_file = self.podman_config_dir.join("_registries_tmp.conf");
        let _ = fs::write(&reg_file, &content);
        if let Ok(wsl_p) = host_path_to_wsl(&reg_file) {
            let cmd = format!(
                "mkdir -p /etc/containers && cp '{}' /etc/containers/registries.conf && chmod 644 /etc/containers/registries.conf && echo REG_OK",
                wsl_p.replace('\'', "'\\''")
            );
            let _ = self.run_wsl(&cmd, Duration::from_secs(15));
        }
    }

    pub async fn cleanup_all(&self) {
        self.stop_wsl_podman_service().await;
        if cfg!(windows) {
            let dname = self.wsl_distro_name();
            let _ = self.run_host_command(&["wsl", "--unregister", &dname], Duration::from_secs(30));
        }
        let data_dir = self.podman_data_dir();
        if data_dir.exists() {
            let _ = fs::remove_dir_all(data_dir);
        }
        if self.podman_config_dir.exists() {
            let _ = fs::remove_dir_all(&self.podman_config_dir);
        }
    }

    pub fn get_data_usage(&self) -> String {
        let data_dir = self.podman_data_dir();
        let mut total = 0u64;
        let mut stack = vec![data_dir];
        while let Some(d) = stack.pop() {
            if let Ok(rd) = fs::read_dir(&d) {
                for ent in rd.flatten() {
                    let p = ent.path();
                    if p.is_dir() {
                        stack.push(p);
                    } else if let Ok(m) = ent.metadata() {
                        total += m.len();
                    }
                }
            }
        }
        let f = total as f64;
        if f >= 1e9 {
            format!("{:.2} GB", f / 1e9)
        } else if f >= 1e6 {
            format!("{:.1} MB", f / 1e6)
        } else {
            format!("{:.1} KB", f / 1e3)
        }
    }

    pub fn get_wsl_status_details(&self) -> Value {
        let dname = self.wsl_distro_name();
        let distro_registered = self.is_wsl_distro_registered();
        if !cfg!(windows) {
            return json!({
                "wsl_available": true,
                "wsl2_enabled": true,
                "default_version": 2,
                "distro_name": dname,
                "distro_registered": distro_registered,
                "distro_version": 2,
                "distro_list_text": "",
                "status_text": "",
            });
        }
        let mut wsl_available = false;
        let mut distro_version: Option<u32> = None;
        let mut distro_list_text = String::new();
        if let Some(res) = self.run_host_command(&["wsl", "--list", "--verbose"], Duration::from_secs(12)) {
            if res.code == 0 {
                wsl_available = true;
                distro_list_text = res.stdout.trim().to_string();
                let ver_re = Regex::new(r"(\d+)\s*$").unwrap();
                for line in distro_list_text.lines() {
                    let cleaned = line.replace('\0', "").trim().to_string();
                    if cleaned.is_empty() || cleaned.to_ascii_uppercase().contains("VERSION") {
                        continue;
                    }
                    if cleaned.contains(&dname) {
                        if let Some(c) = ver_re.captures(&cleaned) {
                            distro_version = c[1].parse::<u32>().ok();
                            break;
                        }
                    }
                }
            }
        }
        let mut default_version: Option<u32> = None;
        let mut status_text = String::new();
        if let Some(res) = self.run_host_command(&["wsl", "--status"], Duration::from_secs(12)) {
            if res.code == 0 {
                wsl_available = true;
                status_text = res.stdout.trim().to_string();
                let def_re = Regex::new(r"(?m)[:：]\s*(\d+)\s*$").unwrap();
                if let Some(c) = def_re.captures(&status_text) {
                    default_version = c[1].parse::<u32>().ok();
                }
            }
        }
        let wsl2_enabled = self.wsl_service_started.load(Ordering::SeqCst)
            || distro_version == Some(2)
            || default_version == Some(2);
        json!({
            "wsl_available": wsl_available,
            "wsl2_enabled": wsl2_enabled,
            "default_version": default_version,
            "distro_name": dname,
            "distro_registered": distro_registered,
            "distro_version": distro_version,
            "distro_list_text": distro_list_text,
            "status_text": status_text,
        })
    }

    pub async fn relocate_data_dir(self: &Arc<Self>, new_path: &str) -> (bool, String) {
        if !cfg!(windows) {
            return (false, "Storage migration is currently supported on Windows only".to_string());
        }
        let source = resolve_real_path(&self.podman_data_dir());
        let target_in = Path::new(new_path.trim());
        if !target_in.is_absolute() {
            return (false, "Target path must be absolute".to_string());
        }
        let target = resolve_real_path(target_in);
        if crate::config::norm_case_string(&source) == crate::config::norm_case_string(&target) {
            return (false, "Target path is the current storage path".to_string());
        }
        if crate::config::is_subpath(&target, &source, true)
            || crate::config::is_subpath(&source, &target, true)
        {
            return (false, "Target path cannot contain or be inside the current storage path".to_string());
        }
        if target.exists()
            && fs::read_dir(&target)
                .map(|mut it| it.next().is_some())
                .unwrap_or(false)
        {
            return (false, "Target directory must be empty".to_string());
        }
        if !source.is_dir() {
            return (false, format!("Current storage directory not found: {}", source.display()));
        }

        if let Err(e) = fs::create_dir_all(&target) {
            return (false, e.to_string());
        }

        let _ = self.machine_stop("").await;
        let dname = self.wsl_distro_name();
        let src_s = source.to_string_lossy().into_owned();
        let dst_s = target.to_string_lossy().into_owned();
        let src_c = source.clone();
        let dst_c = target.clone();
        let mgr_c = Arc::clone(self);
        let prep_res = tokio::task::spawn_blocking(move || -> Result<(), String> {
            let _ = mgr_c.run_host_command(&["wsl", "--terminate", &dname], Duration::from_secs(30));
            let robo = mgr_c.run_host_command(
                &[
                    "robocopy", &src_s, &dst_s, "/E", "/COPY:DAT", "/DCOPY:DAT", "/R:2", "/W:1",
                    "/XJ", "/NFL", "/NDL", "/NJH", "/NJS", "/NP",
                ],
                Duration::from_secs(24 * 3600),
            );
            let code = robo.as_ref().map(|r| r.code).unwrap_or(99);
            if code >= 8 {
                return Err(format!("Failed to copy Runtime data (robocopy code {})", code));
            }
            relocate_wsl_registry_base(&dname, &src_c, &dst_c)?;
            *mgr_c.podman_data_dir.lock().unwrap() = dst_c;
            mgr_c.ensure_base_config_files();
            mgr_c.persist_machine_selection();
            *mgr_c.wsl_distro_cache.lock().unwrap() = None;
            Ok(())
        })
        .await;

        match prep_res {
            Ok(Ok(())) => {
                let (ok, msg) = self.machine_start("").await;
                if ok {
                    let _ = fs::remove_dir_all(&source);
                    return (true, target.to_string_lossy().into_owned());
                }
                let _ = relocate_wsl_registry_base(&self.wsl_distro_name(), &target, &source);
                *self.podman_data_dir.lock().unwrap() = source;
                self.persist_machine_selection();
                (false, msg)
            }
            Ok(Err(e)) => (false, e),
            Err(e) => (false, e.to_string()),
        }
    }
}

fn load_persisted_data_dir(config_path: &Path, channel: &str, default_path: &Path) -> PathBuf {
    if let Ok(raw) = fs::read_to_string(config_path) {
        if let Ok(data) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{FEFF}')) {
            if data.get("channel").and_then(Value::as_str) == Some(channel) {
                if let Some(saved) = data.get("data_dir").and_then(Value::as_str) {
                    let p = Path::new(saved.trim());
                    if p.is_absolute() {
                        return resolve_real_path(p);
                    }
                }
            }
        }
    }
    resolve_real_path(default_path)
}

#[cfg(windows)]
fn relocate_wsl_registry_base(distro_name: &str, old_root: &Path, new_root: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE,
        REG_SZ,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let entries = read_registrations();
    let Some(ent) = entries.iter().find(|e| e.name.as_deref() == Some(distro_name)) else {
        return Err(format!("WSL distribution not found: {}", distro_name));
    };
    let old_base = ent
        .base
        .as_deref()
        .ok_or_else(|| "WSL BasePath missing".to_string())?;
    if !crate::config::is_subpath(Path::new(old_base), old_root, true) {
        return Err(format!(
            "WSL BasePath is outside the current data directory: {}",
            old_base
        ));
    }
    let rel = Path::new(old_base)
        .strip_prefix(old_root)
        .unwrap_or(Path::new(""));
    let replacement = new_root.join(rel).to_string_lossy().into_owned();

    let key_path = to_wide(&format!(
        r"{}\{}",
        crate::runtime_selection::LXSS_SUBKEY,
        ent.id
    ));
    let mut hkey: HKEY = std::ptr::null_mut();
    if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, key_path.as_ptr(), 0, KEY_READ | KEY_WRITE, &mut hkey) }
        != ERROR_SUCCESS
    {
        return Err("Failed to open Lxss registration key for BasePath update".to_string());
    }
    let vn = to_wide("BasePath");
    let vw = to_wide(&replacement);
    let rc = unsafe {
        RegSetValueExW(
            hkey,
            vn.as_ptr(),
            0,
            REG_SZ,
            vw.as_ptr() as *const u8,
            (vw.len() * 2) as u32,
        )
    };
    unsafe { RegCloseKey(hkey) };
    if rc != ERROR_SUCCESS {
        return Err("Failed to update WSL BasePath".to_string());
    }
    let _ = HashSet::<String>::new();
    Ok(())
}

#[cfg(not(windows))]
fn relocate_wsl_registry_base(_distro_name: &str, _old_root: &Path, _new_root: &Path) -> Result<(), String> {
    Ok(())
}
