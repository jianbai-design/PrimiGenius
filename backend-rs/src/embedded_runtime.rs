use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::config::norm_case_string;
use crate::npipe_docker::OwnedEngineClient;
use crate::runtime_migration::{
    build_migrate_command, check_patch_series_compatible, parse_static_dir_from_probe,
    pinned_cli_member, sha256_file_hex, PENDING, VERSION_COMMAND,
};
use crate::yamux_bridge::{DirectBridge, DirectBridgeSlot};

pub const RUNTIME_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

fn use_external_bridge_mode() -> bool {
    matches!(
        std::env::var("PRIMIGENIUS_BRIDGE_MODE")
            .ok()
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("external" | "legacy" | "npipe")
    )
}

#[derive(Clone, PartialEq, Eq)]
struct FileTuple(String, u64, u128);

pub struct EmbeddedRuntime {
    pub bundle: PathBuf,
    pub identity: String,
    pub pipe: String,
    pub control_pipe: String,
    pub socket: String,
    pub process: Mutex<Option<Child>>,
    pub bridge_slot: Arc<DirectBridgeSlot>,
    pub use_external_bridge: bool,
    pub last_error: Mutex<String>,
    pub engine_info: Mutex<Value>,
    validated: Mutex<Option<Vec<FileTuple>>>,
    pub migration_blocked: AtomicBool,
}

impl EmbeddedRuntime {
    pub fn new(app_install_dir: &Path, runtime_channel: &str) -> Arc<Self> {
        let roots = [
            app_install_dir.join("resources").join("runtime"),
            app_install_dir.join("runtime").join("release"),
            app_install_dir.join("runtime").join("dist"),
        ];
        let bundle = roots
            .iter()
            .find(|p| p.join("manifest.json").is_file())
            .cloned()
            .unwrap_or_else(|| roots[2].clone());

        let norm_install = norm_case_string(app_install_dir);
        let domain = std::env::var("USERDOMAIN").unwrap_or_default();
        let user = std::env::var("USERNAME").unwrap_or_default();
        let identity_raw = format!("{}|{}|{}|{}", norm_install, runtime_channel, domain, user);
        let digest = Sha256::digest(identity_raw.as_bytes());
        let identity = hex::encode(digest)[..24].to_string();

        let pipe = format!(r"\\.\pipe\primigenius-{}", identity);
        let control_pipe = format!("{}-control", pipe);
        let socket = format!("/run/primigenius/{}/engine.sock", identity);

        Arc::new(Self {
            bundle,
            identity,
            pipe,
            control_pipe,
            socket,
            process: Mutex::new(None),
            bridge_slot: DirectBridgeSlot::new(),
            use_external_bridge: use_external_bridge_mode(),
            last_error: Mutex::new(String::new()),
            engine_info: Mutex::new(json!({})),
            validated: Mutex::new(None),
            migration_blocked: AtomicBool::new(false),
        })
    }

    pub fn client(&self) -> OwnedEngineClient {
        if self.use_external_bridge {
            OwnedEngineClient::new(&self.pipe, &self.identity)
        } else {
            OwnedEngineClient::with_bridge(&self.pipe, &self.identity, Arc::clone(&self.bridge_slot))
        }
    }

    pub fn manifest(&self) -> Result<Value, String> {
        let mpath = self.bundle.join("manifest.json");
        let text = fs::read_to_string(&mpath).map_err(|e| e.to_string())?;
        let data: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        if data.get("engine").and_then(Value::as_str) != Some("primigenius-libpod")
            || data.get("schema_version").and_then(Value::as_i64) != Some(1)
        {
            return Err("Unsupported embedded runtime manifest".to_string());
        }
        Ok(data)
    }

    pub fn validate(&self) -> Result<Value, String> {
        let data = self.manifest()?;
        let required: &[&str] = if self.use_external_bridge {
            &[
                "primigenius-engine",
                "primigenius-bridge-linux",
                "primigenius-bridge.exe",
            ]
        } else {
            &["primigenius-engine", "primigenius-bridge-linux"]
        };
        let mut sig = Vec::with_capacity(required.len() + 1);
        for name in required {
            let p = self.bundle.join(name);
            let meta = fs::metadata(&p).map_err(|e| e.to_string())?;
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            sig.push(FileTuple((*name).to_string(), meta.len(), mtime));
        }
        let mmeta = fs::metadata(self.bundle.join("manifest.json")).map_err(|e| e.to_string())?;
        let mmtime = mmeta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        sig.push(FileTuple("manifest".to_string(), mmeta.len(), mmtime));

        if self.validated.lock().unwrap().as_ref() == Some(&sig) {
            return Ok(data);
        }

        for name in required {
            let expected = data
                .get("files")
                .and_then(|f| f.get(*name))
                .and_then(Value::as_str)
                .ok_or_else(|| format!("Runtime artifact has no checksum: {}", name))?;
            let actual = sha256_file_hex(&self.bundle.join(name))?;
            if actual != expected {
                return Err(format!("Runtime artifact checksum mismatch: {}", name));
            }
        }
        *self.validated.lock().unwrap() = Some(sig);
        Ok(data)
    }

    pub fn available(&self) -> bool {
        match self.validate() {
            Ok(_) => true,
            Err(e) => {
                *self.last_error.lock().unwrap() = e;
                false
            }
        }
    }

    pub fn bridge_has_exited(&self) -> bool {
        if self.use_external_bridge {
            let mut proc_guard = self.process.lock().unwrap();
            if let Some(child) = proc_guard.as_mut() {
                if let Ok(Some(_)) = child.try_wait() {
                    return true;
                }
            }
            false
        } else {
            self.bridge_slot.is_exited()
        }
    }

    pub async fn ping(&self, timeout: Duration) -> bool {
        if self.bridge_has_exited() {
            *self.last_error.lock().unwrap() =
                "Runtime bridge exited; see runtime-bridge.log".to_string();
            return false;
        }

        let client = self.client();
        match client.ping_runtime(timeout).await {
            Ok(data) => {
                if data.get("engine").and_then(Value::as_str) != Some("primigenius-libpod") {
                    *self.last_error.lock().unwrap() =
                        "The connected process is not the embedded engine".to_string();
                    return false;
                }
                match self.manifest() {
                    Ok(expected) => {
                        if data.get("version") != expected.get("podman_version")
                            || data.get("commit") != expected.get("podman_commit")
                        {
                            *self.last_error.lock().unwrap() = "The connected engine does not match this build's fixed runtime; stop the previous application before retrying".to_string();
                            return false;
                        }
                    }
                    Err(e) => {
                        *self.last_error.lock().unwrap() = e;
                        return false;
                    }
                }
                *self.engine_info.lock().unwrap() = data;
                self.last_error.lock().unwrap().clear();
                true
            }
            Err(e) => {
                *self.last_error.lock().unwrap() = e;
                false
            }
        }
    }

    pub fn stop_bridge(&self) {
        self.bridge_slot.clear_and_shutdown();
        crate::npipe_docker::clear_npipe_pool(&self.pipe);
        let child_opt = self.process.lock().unwrap().take();
        if let Some(mut child) = child_opt {
            if let Ok(None) = child.try_wait() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        crate::npipe_docker::clear_npipe_pool(&self.pipe);
    }

    pub async fn stop(&self) {
        if self.ping(RUNTIME_PROBE_TIMEOUT).await {
            let client = self.client();
            if let Err(e) = client.shutdown_engine(Duration::from_secs(3)).await {
                *self.last_error.lock().unwrap() = e;
            } else {
                let deadline = Instant::now() + Duration::from_secs(3);
                while Instant::now() < deadline && self.ping(Duration::from_secs(1)).await {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
        self.stop_bridge();
    }

    pub fn launch_bridge_process(
        &self,
        wsl_distro_name: &str,
        podman_data_dir: &Path,
        helper_wsl: &str,
        engine_wsl: &str,
    ) -> Result<(), String> {
        if !self.use_external_bridge {
            let bridge = DirectBridge::spawn_wsl(
                wsl_distro_name,
                podman_data_dir,
                helper_wsl,
                engine_wsl,
                &self.socket,
            )?;
            self.bridge_slot.replace(bridge);
            return Ok(());
        }

        fs::create_dir_all(podman_data_dir).map_err(|e| e.to_string())?;
        let log_path = podman_data_dir.join("runtime-bridge.log");
        let log_file = fs::File::create(&log_path).map_err(|e| e.to_string())?;

        let bridge_exe = self.bundle.join("primigenius-bridge.exe");
        let mut cmd = Command::new(bridge_exe);
        cmd.args([
            "--pipe",
            &self.pipe,
            "--distro",
            wsl_distro_name,
            "--helper",
            helper_wsl,
            "--engine",
            engine_wsl,
            "--socket",
            &self.socket,
        ]);
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::null());
        cmd.stderr(Stdio::from(log_file));
        cmd.env("LANG", "C.UTF-8");
        cmd.env("LC_ALL", "C.UTF-8");

        let existing_wslenv = std::env::var("WSLENV").unwrap_or_default();
        let mut forwarded: Vec<String> = existing_wslenv
            .split(':')
            .filter(|v| {
                !v.is_empty()
                    && !matches!(v.split('/').next().unwrap_or(""), "LANG" | "LC_ALL")
            })
            .map(ToString::to_string)
            .collect();
        forwarded.push("LANG".to_string());
        forwarded.push("LC_ALL".to_string());
        cmd.env("WSLENV", forwarded.join(":"));

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }

        let child = cmd.spawn().map_err(|e| format!("Failed to spawn bridge: {}", e))?;
        *self.process.lock().unwrap() = Some(child);
        Ok(())
    }

    pub fn maybe_migrate_blocking<F>(
        &self,
        run_wsl: F,
        manifest: &Value,
        host_to_wsl: &dyn Fn(&Path) -> Result<String, String>,
    ) -> Result<bool, String>
    where
        F: Fn(&str, Duration) -> Option<(i32, String, String)>,
    {
        let check = run_wsl(VERSION_COMMAND, Duration::from_secs(6));
        let Some((code, stdout, stderr)) = check else {
            return Err("Linux environment is unavailable: WSL command timed out".to_string());
        };
        if code != 0 {
            let detail = if !stderr.trim().is_empty() {
                stderr.trim().to_string()
            } else {
                stdout.trim().to_string()
            };
            return Err(format!("Linux environment is unavailable: {}", detail));
        }

        let mut installed = stdout
            .split_whitespace()
            .last()
            .unwrap_or("")
            .to_string();
        let target_ver = manifest
            .get("podman_version")
            .and_then(Value::as_str)
            .unwrap_or("");

        if installed == PENDING {
            let rec_cmd = build_migrate_command("recover", "", "", "", "", "", "");
            let Some((rc, r_out, r_err)) = run_wsl(&rec_cmd, Duration::from_secs(120)) else {
                self.migration_blocked.store(true, Ordering::SeqCst);
                return Err("WSL migration command timed out No WSL disk or image store was reset or recreated.".to_string());
            };
            if rc != 0 {
                self.migration_blocked.store(true, Ordering::SeqCst);
                let detail = if !r_err.trim().is_empty() { r_err } else { r_out };
                return Err(format!("{} No WSL disk or image store was reset or recreated.", detail.trim()));
            }
            installed = r_out.split_whitespace().last().unwrap_or("").to_string();
        }

        if installed != target_ver {
            if let Err(e) = check_patch_series_compatible(&installed, target_ver) {
                self.migration_blocked.store(true, Ordering::SeqCst);
                return Err(e);
            }
            let archive_host = self.bundle.join("rootfs.tar.gz");
            let wsl_archive = host_to_wsl(&archive_host)?;
            let (archive, member, digest) =
                pinned_cli_member(&self.bundle, manifest, &wsl_archive).map_err(|e| {
                    self.migration_blocked.store(true, Ordering::SeqCst);
                    e
                })?;
            let Some((pc, p_out, p_err)) =
                run_wsl("/usr/bin/podman --log-level=debug info --format=json", Duration::from_secs(30))
            else {
                self.migration_blocked.store(true, Ordering::SeqCst);
                return Err("WSL migration probe timed out".to_string());
            };
            if pc != 0 {
                self.migration_blocked.store(true, Ordering::SeqCst);
                return Err(format!("{} No WSL disk or image store was reset or recreated.", p_err.trim()));
            }
            let (static_dir, database) = parse_static_dir_from_probe(&p_out, &p_err).map_err(|e| {
                self.migration_blocked.store(true, Ordering::SeqCst);
                e
            })?;
            let mig_cmd = build_migrate_command(
                "migrate",
                &archive,
                &member,
                &digest,
                target_ver,
                &static_dir,
                database,
            );
            let Some((mc, m_out, m_err)) = run_wsl(&mig_cmd, Duration::from_secs(120)) else {
                self.migration_blocked.store(true, Ordering::SeqCst);
                return Err("WSL migration command timed out".to_string());
            };
            if mc != 0 {
                self.migration_blocked.store(true, Ordering::SeqCst);
                let detail = if !m_err.trim().is_empty() { m_err } else { m_out };
                return Err(format!("{} No WSL disk or image store was reset or recreated.", detail.trim()));
            }
            return Ok(true);
        }

        Ok(stdout.trim() == PENDING)
    }

    pub fn status_json(&self, raw_connection_state: &str, wsl_storage_missing: bool, retry_after_secs: f64) -> Value {
        let state = match raw_connection_state {
            "degraded" | "backoff" => "recovering",
            "recovery_failed" => "attention",
            other => other,
        };
        let last_err = if matches!(state, "stopped" | "undeployed") {
            String::new()
        } else {
            self.last_error.lock().unwrap().clone()
        };
        let eng_ver = self
            .engine_info
            .lock()
            .unwrap()
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        json!({
            "state": state,
            "transport": if self.use_external_bridge { "npipe-stdio-unix" } else { "stdio-yamux-unix" },
            "storage_missing": wsl_storage_missing,
            "engine": "primigenius-libpod",
            "engine_version": eng_ver,
            "engine_ready": state == "ready",
            "last_error": last_err,
            "next_retry_seconds": retry_after_secs.max(0.0),
        })
    }
}
