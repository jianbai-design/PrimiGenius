mod analysis_queue;
mod cli_binder;
mod config;
mod container_metrics;
mod embedded_runtime;
mod java_runtime;
mod library_compat;
mod log_journal;
mod mirror_accel;
mod npipe_docker;
mod offline_r;
mod output_postprocess;
mod plugin_archive;
mod plugin_registry;
mod plugin_source;
mod podman_manager;
mod preview;
mod routes_podman;
mod routes_r;
mod routes_run;
mod routes_webapp;
mod runtime_logs;
mod runtime_migration;
mod runtime_selection;
mod runtime_storage;
mod security;
mod state_db;
mod wsl_io_accel;
mod wsl_registration;
mod wsl_uninstall;
mod yamux_bridge;

use std::io::Write;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::middleware;
use axum::routing::{get, post};
use axum::Router;
use tower_http::cors::CorsLayer;

use config::{AppPaths, AppState};

#[cfg(windows)]
fn setup_utf8_console() {
    unsafe {
        windows_sys::Win32::System::Console::SetConsoleOutputCP(65001);
        windows_sys::Win32::System::Console::SetConsoleCP(65001);
    }
}

#[cfg(not(windows))]
fn setup_utf8_console() {}

fn spawn_parent_exit_watchdog(shutdown: Arc<tokio::sync::Notify>, state: Arc<AppState>) {
    let Ok(ppid_str) = std::env::var("PRIMIGENIUS_PARENT_PID") else {
        return;
    };
    let Ok(ppid) = ppid_str.trim().parse::<u32>() else {
        return;
    };
    if ppid == 0 {
        return;
    }
    #[cfg(windows)]
    std::thread::spawn(move || {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, INFINITE};
        const SYNCHRONIZE_ACCESS: u32 = 0x0010_0000;
        unsafe {
            let handle = OpenProcess(SYNCHRONIZE_ACCESS, 0, ppid);
            if !handle.is_null() {
                WaitForSingleObject(handle, INFINITE);
                CloseHandle(handle);
            }
        }
        state.shutdown_requested.store(true, Ordering::SeqCst);
        shutdown.notify_waiters();
        std::thread::sleep(std::time::Duration::from_secs(3));
        state.podman_manager.runtime.stop_bridge();
        state.log_journal.close();
        state.state_db.close();
        std::process::exit(0);
    });
    #[cfg(not(windows))]
    {
        let _ = (shutdown, state);
    }
}

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        // Logs
        .route("/logs/events", post(log_journal::append_client_logs))
        .route("/logs/history", get(log_journal::log_history))
        .route("/logs/download", get(log_journal::download_run_logs))
        .route("/logs/stream", get(log_journal::stream_run_logs))
        // Plugins
        .route("/get-plugins", get(plugin_registry::get_plugins))
        .route(
            "/update-plugin-category",
            post(plugin_registry::update_plugin_category),
        )
        .route(
            "/preview-plugin-archive",
            post(plugin_archive::preview_plugin_archive),
        )
        .route(
            "/prepare-plugin-source",
            post(plugin_archive::prepare_plugin_source),
        )
        .route(
            "/package-plugin-source",
            post(plugin_archive::package_plugin_source),
        )
        .route(
            "/prepare-plugin-upload",
            post(plugin_archive::package_plugin_source),
        )
        .route(
            "/install-plugin-panel",
            post(plugin_archive::install_plugin_panel),
        )
        .route("/uninstall-plugin", post(plugin_archive::uninstall_plugin))
        // High-speed native Rust preview + filesystem endpoints
        .route("/preview/open", post(preview::preview_open))
        .route("/preview/page", post(preview::preview_page))
        .route("/preview/search", post(preview::preview_search))
        .route("/preview/close", post(preview::preview_close))
        .route("/list-dir", get(preview::list_dir))
        .route("/get-app-paths", get(preview::get_app_paths))
        .route("/remove-dir", post(preview::remove_dir))
        .route("/r/list-outputs", get(preview::r_list_outputs))
        .route("/r/read-file", get(preview::r_read_file))
        .route("/r/serve-file", get(preview::r_serve_file))
        .route("/r_outputs/*filename", get(preview::serve_r_output))
        // Container & Embedded Libpod Runtime endpoints (45 routes)
        .route("/check-podman", get(routes_podman::check_podman))
        .route(
            "/podman/runtime-status",
            get(routes_podman::runtime_status).post(routes_podman::runtime_status),
        )
        .route("/podman/client-type", get(routes_podman::podman_client_type))
        .route("/podman/info", get(routes_podman::podman_info))
        .route("/podman/wsl-status", get(routes_podman::podman_wsl_status))
        .route("/podman/diagnostics", get(routes_podman::podman_diagnostics))
        .route("/podman/events", get(routes_podman::podman_events_stream))
        .route("/podman/containers", get(routes_podman::list_containers))
        .route(
            "/podman/containers/cleanup",
            post(routes_podman::cleanup_exited_containers),
        )
        .route(
            "/podman/containers/:container_id/remove",
            post(routes_podman::remove_single_container),
        )
        .route(
            "/podman/containers/:container_id/detail",
            get(routes_podman::container_detail),
        )
        .route(
            "/podman/containers/:container_id/logs",
            get(routes_podman::container_logs_stream),
        )
        .route(
            "/podman/container-stats/:container_id",
            get(routes_podman::container_stats),
        )
        .route(
            "/podman/container-stats-stream/:container_id",
            get(routes_podman::container_stats_stream),
        )
        .route("/podman/images", get(routes_podman::podman_list_images))
        .route(
            "/podman/images/remove",
            post(routes_podman::podman_remove_image),
        )
        .route(
            "/podman/images/export",
            post(routes_podman::podman_export_image),
        )
        .route(
            "/podman/images/load",
            post(routes_podman::podman_load_image_archive),
        )
        .route(
            "/podman/images/search",
            get(routes_podman::podman_search_images),
        )
        .route(
            "/podman/images/hub-size",
            get(routes_podman::podman_hub_image_size),
        )
        .route(
            "/podman/images/detail",
            get(routes_podman::podman_hub_image_detail),
        )
        .route(
            "/podman/images/pull",
            post(routes_podman::podman_pull_image),
        )
        .route(
            "/podman/network-profile",
            get(routes_podman::podman_network_profile_get)
                .post(routes_podman::podman_network_profile_set),
        )
        .route(
            "/podman/plugin-image",
            post(routes_podman::podman_switch_plugin_image),
        )
        .route(
            "/podman/config",
            get(routes_podman::podman_config_read).post(routes_podman::podman_config_write),
        )
        .route("/podman/mirror", post(routes_podman::podman_mirror_configure))
        .route(
            "/podman/custom-mirrors",
            get(routes_podman::podman_custom_mirrors_get)
                .post(routes_podman::podman_custom_mirrors_set),
        )
        .route(
            "/podman/machine/status",
            get(routes_podman::podman_machine_status),
        )
        .route(
            "/podman/machine/init",
            post(routes_podman::podman_machine_init),
        )
        .route(
            "/podman/machine/start",
            post(routes_podman::podman_machine_start),
        )
        .route(
            "/podman/machine/stop",
            post(routes_podman::podman_machine_stop),
        )
        .route(
            "/podman/machine/reset",
            post(routes_podman::podman_machine_reset),
        )
        .route(
            "/podman/machine/relocate",
            post(routes_podman::podman_machine_relocate),
        )
        .route("/podman/auto-setup", post(routes_podman::podman_auto_setup))
        .route("/podman/cleanup", post(routes_podman::podman_full_cleanup))
        .route("/podman/storage", get(routes_podman::podman_storage))
        .route(
            "/podman/storage-maintenance",
            post(routes_podman::podman_storage_maintenance),
        )
        .route("/podman/shutdown", post(routes_podman::podman_shutdown))
        .route("/podman/suspend", post(routes_podman::podman_suspend))
        .route("/podman/resume", post(routes_podman::podman_resume))
        .route(
            "/podman/api-service/start",
            post(routes_podman::podman_api_service_start),
        )
        .route(
            "/podman/api-service/stop",
            post(routes_podman::podman_api_service_stop),
        )
        // Plugin WebApp & Bridge (6 routes)
        .route(
            "/plugin-webapp/:plugin_id/*filename",
            get(routes_webapp::serve_plugin_webapp),
        )
        .route(
            "/plugin-webapp-api/:plugin_id/bridge/config",
            get(routes_webapp::plugin_webapp_bridge_config),
        )
        .route(
            "/plugin-webapp-api/:plugin_id/bridge/client.js",
            get(routes_webapp::plugin_webapp_bridge_client),
        )
        .route(
            "/plugin-webapp-api/:plugin_id/bridge/register-files",
            post(routes_webapp::plugin_webapp_bridge_register_files),
        )
        .route(
            "/plugin-webapp-api/:plugin_id/bridge/tasks/:task_id",
            post(routes_webapp::plugin_webapp_bridge_run_task),
        )
        .route(
            "/plugin-webapp-data/:plugin_id/:token/*filename",
            get(routes_webapp::plugin_webapp_bridge_file)
                .head(routes_webapp::plugin_webapp_bridge_file),
        )
        // Binary Setup, Plugin Execution, Queue & Stop (10 routes)
        .route(
            "/setup-plugin-binary",
            post(routes_run::setup_plugin_binary),
        )
        .route(
            "/setup-plugin-binary-start",
            post(routes_run::setup_plugin_binary_start),
        )
        .route(
            "/setup-plugin-binary-status",
            get(routes_run::setup_plugin_binary_status),
        )
        .route("/run-plugin", post(routes_run::run_plugin))
        .route("/analysis/jobs", get(routes_run::list_analysis_jobs))
        .route(
            "/analysis/jobs/:run_id",
            get(routes_run::get_analysis_job),
        )
        .route(
            "/analysis/queue-config",
            get(routes_run::analysis_queue_config_get)
                .post(routes_run::analysis_queue_config_post),
        )
        .route("/analysis/enqueue", post(routes_run::enqueue_analysis_job))
        .route("/analysis/resume", post(routes_run::resume_analysis_job))
        .route("/stop-container", post(routes_run::stop_container))
        // R Runtime & Package Management (12 routes)
        .route("/r/scan-deps", post(routes_r::r_scan_deps))
        .route("/r/repo", get(routes_r::r_repo_status))
        .route("/r/check-runtime", get(routes_r::r_check_runtime))
        .route("/r/prepare-runtime", post(routes_r::r_prepare_runtime))
        .route(
            "/r/cleanup-previous-runtime",
            post(routes_r::r_cleanup_previous_runtime),
        )
        .route("/r/set-repo", post(routes_r::r_set_repo))
        .route("/r/list-packages", get(routes_r::r_list_packages))
        .route("/r/search-packages", get(routes_r::r_search_packages))
        .route("/r/install-packages", post(routes_r::r_install_packages))
        .route("/r/install-status", get(routes_r::r_install_status))
        .route("/r/delete-packages", post(routes_r::r_delete_packages))
        .route("/r/run-script", post(routes_r::r_run_script))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            security::guard_runtime_and_headers,
        ))
        .layer(CorsLayer::permissive())
        .with_state(state)
}

fn main() {
    setup_utf8_console();
    let args: Vec<String> = std::env::args().collect();

    // Early CLI modes must execute BEFORE initializing the HTTP server.
    if args.iter().any(|a| a == "--uninstall-runtime") {
        let paths = AppPaths::discover();
        let code = wsl_uninstall::run_uninstall_cli(&paths.app_install_dir);
        std::process::exit(code);
    }

    if args.iter().any(|a| a == "--compact-vhdx") {
        let paths = AppPaths::discover();
        let mut channel = String::new();
        if let Some(pos) = args.iter().position(|a| a == "--channel") {
            if let Some(ch) = args.get(pos + 1) {
                if ch == "stable" || ch == "dev" {
                    channel = ch.clone();
                }
            }
        }
        let code = runtime_storage::compact_registered_disk_cli(&paths.app_install_dir, &channel);
        std::process::exit(code);
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Failed to build Tokio runtime");

    if args.iter().any(|a| a == "--prepare-offline-r") {
        let paths = AppPaths::discover();
        let code = rt.block_on(run_prepare_offline_r_cli(paths));
        std::process::exit(code);
    }

    rt.block_on(async_main());
}

async fn run_prepare_offline_r_cli(paths: AppPaths) -> i32 {
    let result_dir = paths
        .app_install_dir
        .join("resources")
        .join("r-environment")
        .join("stage");
    let _ = std::fs::create_dir_all(&result_dir);
    let state = AppState::new(paths, false);

    let (exit_code, detail) = match async {
        let (ok, message) = state.podman_manager.auto_setup().await;
        if !ok {
            return Err(message);
        }
        state.offline_r.ensure().await.map(|_| ())
    }
    .await
    {
        Ok(()) => (0, String::new()),
        Err(err) => {
            state.sys_log(
                None,
                "R",
                &format!("[R-ENV] Installation needs attention: {}", err),
            );
            (1, err)
        }
    };

    let _ = state.log_journal.flush();
    state.podman_manager.stop_wsl_podman_service().await;
    state.log_journal.close();
    state.state_db.close();

    let result_file = result_dir.join("install-result.txt");
    let tmp_file = result_dir.join("install-result.txt.tmp");
    if std::fs::write(&tmp_file, format!("{}\n{}", exit_code, detail)).is_ok() {
        if std::fs::rename(&tmp_file, &result_file).is_err() {
            let _ = std::fs::remove_file(&result_file);
            let _ = std::fs::rename(&tmp_file, &result_file);
        }
    }
    exit_code
}

async fn async_main() {
    let paths = AppPaths::discover();
    let state = AppState::new(paths, true);

    state.log_journal.enqueue(
        "__system__",
        "Linux",
        &["[SYSTEM] Starting PrimiGenius Rust backend...".to_string()],
        false,
    );

    // Start runtime engine asynchronously in background
    let startup_state = Arc::clone(&state);
    startup_state
        .podman_manager
        .async_setup_running
        .store(true, Ordering::SeqCst);
    tokio::spawn(async move {
        let _ = startup_state.podman_manager.auto_setup().await;
        startup_state
            .podman_manager
            .async_setup_running
            .store(false, Ordering::SeqCst);

        if startup_state
            .podman_manager
            .wsl_storage_missing
            .load(Ordering::SeqCst)
        {
            let err = startup_state.podman_manager.runtime_last_error();
            startup_state
                .offline_r
                .set_state("attention", "engine-storage-missing", Some(&err));
        } else if startup_state.podman_manager.is_engine_ready().await {
            let preload_state = Arc::clone(&startup_state);
            tokio::spawn(async move {
                routes_podman::preload_runtime_caches(Arc::clone(&preload_state)).await;
                let _ = preload_state
                    .docker_events_tx
                    .send(serde_json::json!({ "Type": "image", "Action": "resync" }).to_string());
                let _ = preload_state
                    .docker_events_tx
                    .send(serde_json::json!({ "Type": "container", "Action": "resync" }).to_string());
            });
            startup_state.offline_r.start();
            let journal = Arc::clone(&startup_state.log_journal);
            let _ = startup_state
                .wsl_rlibs_accel
                .warm_async(
                    &startup_state.podman_manager,
                    &startup_state.r_libs_dir,
                    Arc::new(move |msg| {
                        journal.enqueue("__system__", "Linux", &[msg.to_string()], false);
                    }),
                )
                .await;

            // Background stale container cleanup
            let client = startup_state.podman_manager.engine_client();
            let owner_filter = format!(
                "primigenius.owner={}",
                startup_state.podman_manager.runtime.identity
            );
            let mut filters = std::collections::HashMap::new();
            filters.insert("label", vec![owner_filter.as_str()]);
            if let Ok(list) = client
                .list_containers(true, Some(&filters), std::time::Duration::from_secs(10))
                .await
            {
                for c in list {
                    let st = c
                        .get("State")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if matches!(st.as_str(), "exited" | "dead" | "created") {
                        if let Some(cid) = c.get("Id").and_then(|v| v.as_str()) {
                            let _ = client.remove_container(cid, true).await;
                        }
                    }
                }
            }
        }
    });

    // Warm up plugin registry asynchronously
    let warmup_registry = Arc::clone(&state.plugin_registry);
    let warmup_journal = Arc::clone(&state.log_journal);
    tokio::task::spawn_blocking(move || {
        let plugins = warmup_registry.load_all_plugins();
        warmup_journal.enqueue(
            "__system__",
            "Linux",
            &[format!(
                "[SYSTEM] Plugin config cache warmed up ({} plugins)",
                plugins.len()
            )],
            false,
        );
    });

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("Failed to bind 127.0.0.1:0");
    let port = listener
        .local_addr()
        .expect("Failed to read bound port")
        .port();

    println!("PRIMIGENIUS_API_PORT={}", port);
    let _ = std::io::stdout().flush();

    let shutdown_notify = Arc::new(tokio::sync::Notify::new());
    spawn_parent_exit_watchdog(Arc::clone(&shutdown_notify), Arc::clone(&state));

    let app = build_router(state.clone());
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = shutdown_notify.notified() => {}
            }
            state.podman_manager.runtime.stop_bridge();
            state.log_journal.close();
            state.state_db.close();
        })
        .await
        .expect("HTTP server failed");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::path::Path;
    use std::time::Duration;

    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use axum::Json;
    use chrono::Utc;
    use http_body_util::BodyExt;
    use serde_json::{json, Map, Value};
    use tempfile::TempDir;
    use tower::ServiceExt;

    fn test_state(tmp: &TempDir) -> Arc<AppState> {
        let paths = AppPaths::for_root(tmp.path().to_path_buf(), Some(tmp.path().join("logs")));
        AppState::new(paths, false)
    }

    async fn json_body(resp: axum::response::Response) -> Value {
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn test_security_guard_rejects_bad_host_and_cross_origin() {
        let tmp = TempDir::new().unwrap();
        let mut s = (*test_state(&tmp)).clone();
        s.desktop_token_override = Some("secret-tok".to_string());
        let app = build_router(Arc::new(s));

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/get-app-paths")
                    .header("Host", "evil.example:8080")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);

        let resp2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/get-app-paths")
                    .header("Host", "127.0.0.1:9000")
                    .header("Origin", "null")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp2.status(), StatusCode::FORBIDDEN);

        let resp3 = app
            .oneshot(
                Request::builder()
                    .uri("/get-app-paths")
                    .header("Host", "127.0.0.1:9000")
                    .header("Origin", "null")
                    .header("X-PrimiGenius-Desktop", "secret-tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp3.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn test_log_journal_and_history_endpoints() {
        let tmp = TempDir::new().unwrap();
        let state = test_state(&tmp);
        let app = build_router(Arc::clone(&state));

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/logs/events")
                    .header("Host", "127.0.0.1:5000")
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        json!({"runId": "run-1/step-1", "channel": "Linux", "message": "hello\nworld"})
                            .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        let hist = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/logs/history?runId=run-1&afterSeq=0")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(hist.status(), StatusCode::OK);
        let body = json_body(hist).await;
        let events = body["events"].as_array().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["line"], "[Linux] hello");
        assert_eq!(events[1]["line"], "[Linux] world");

        // Live broadcast delivers events in-memory before the 50ms SQLite batch flush
        let mut live_rx = state.log_journal.subscribe_live();
        let sys_ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/logs/events")
                    .header("Host", "127.0.0.1:5000")
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        json!({"runId": "__system__", "channel": "UI", "message": "[SYSTEM] Ready."})
                            .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(sys_ok.status(), StatusCode::OK);
        let live_batch = tokio::time::timeout(std::time::Duration::from_secs(1), live_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(live_batch.len(), 1);
        assert_eq!(live_batch[0].run_id, "__system__");
        assert_eq!(live_batch[0].line, "[UI] [SYSTEM] Ready.");
        assert_eq!(live_batch[0].seq, 3);

        let sys_hist = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/logs/history?runId=__system__&afterSeq=0")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(sys_hist.status(), StatusCode::OK);
        let sys_body = json_body(sys_hist).await;
        assert_eq!(sys_body["events"][0]["seq"], 3);
        assert_eq!(sys_body["events"][0]["line"], "[UI] [SYSTEM] Ready.");

        // Invalid runIds are still rejected
        for bad_id in ["../bad", "_bad"] {
            let bad = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/logs/events")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(
                            json!({"runId": bad_id, "channel": "UI", "message": "x"}).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
        }
    }

    #[test]
    fn test_state_db_recovery_and_lru() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("state.sqlite3");
        {
            let db1 = state_db::StateDatabase::new(db_path.clone());
            let reg1 = state_db::PersistentRegistry::new(db1, "r-install", 2, true);
            reg1.set("job-running", json!({"status": "running", "pkg": "ggplot2"}))
                .unwrap();
            reg1.set("job-done", json!({"status": "completed", "pkg": "dplyr"}))
                .unwrap();
        }
        let db2 = state_db::StateDatabase::new(db_path);
        let reg2 = state_db::PersistentRegistry::new(db2, "r-install", 2, true);
        let recovered = reg2.get("job-running").unwrap();
        assert_eq!(recovered["status"], "failed");
        assert_eq!(recovered["exit_code"], -1);
        assert_eq!(reg2.get("job-done").unwrap()["status"], "completed");
    }

    #[test]
    fn test_cli_binder_quoting_and_declarative_flags() {
        let defs = vec![
            json!({"id": "expr", "type": "text"}),
            json!({"id": "threads", "type": "number", "cli_flag": "--threads"}),
            json!({"id": "dedup", "type": "text", "cli_flag": "-o"}),
            json!({"id": "flag", "type": "checkbox", "cli_flag": "--verbose"}),
            json!({"id": "unused_opt", "type": "text", "cli_flag": "--extra"}),
        ];
        let mut params = Map::new();
        params.insert("expr".into(), json!("a'b$c"));
        params.insert("threads".into(), json!(8));
        params.insert("dedup".into(), json!("my out.txt"));
        params.insert("flag".into(), json!(true));
        params.insert("unused_opt".into(), json!("val 1"));

        let rendered = cli_binder::render_command_parameters(
            "tool '{expr}' {threads} -o {dedup} {flag} {cli_args}",
            &defs,
            &params,
            &HashSet::new(),
            &HashSet::new(),
            None,
        );
        assert_eq!(
            rendered,
            "tool 'a'\\''b$c' --threads 8 -o 'my out.txt' --verbose --extra 'val 1'"
        );
    }

    #[test]
    fn test_output_postprocess_streaming_strip() {
        let tmp = TempDir::new().unwrap();
        let out_dir = tmp.path();
        let existing = out_dir.join("old.txt");
        std::fs::write(&existing, "unchanged /workspace/foo.txt\n").unwrap();
        let snap = output_postprocess::snapshot_output_dir(out_dir);

        let modified = out_dir.join("result.tsv");
        std::fs::write(&modified, "sample\t/data/mnt_1/reads.fq\n").unwrap();

        let cleaned = output_postprocess::strip_mount_paths_in_outputs(
            out_dir,
            &["/custom/mount".to_string()],
            Some(&snap),
            None,
        );
        assert_eq!(cleaned, vec!["result.tsv".to_string()]);
        assert_eq!(
            std::fs::read_to_string(&modified).unwrap(),
            "sample\treads.fq\n"
        );
        assert_eq!(
            std::fs::read_to_string(&existing).unwrap(),
            "unchanged /workspace/foo.txt\n"
        );
    }

    #[tokio::test]
    async fn test_plugin_registry_and_category_update() {
        let tmp = TempDir::new().unwrap();
        let pdir = tmp.path().join("plugins").join("linux").join("fastqc_demo");
        std::fs::create_dir_all(pdir.join("bin")).unwrap();
        std::fs::write(pdir.join("bin").join("fastqc"), b"#!/bin/sh\n").unwrap();
        std::fs::write(
            pdir.join("config.json"),
            json!({
                "id": "fastqc_demo",
                "name": {"en": "FastQC Demo", "zh": "FastQC 示例"},
                "local_binary": true,
                "binary_name": "fastqc"
            })
            .to_string(),
        )
        .unwrap();

        let state = test_state(&tmp);
        let app = build_router(Arc::clone(&state));
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/get-plugins")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = json_body(resp).await;
        let plugins = body["plugins"].as_array().unwrap();
        assert_eq!(plugins.len(), 1);
        assert_eq!(plugins[0]["id"], "fastqc_demo");
        assert_eq!(plugins[0]["is_installed"], true);

        let upd = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/update-plugin-category")
                    .header("Host", "127.0.0.1:5000")
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        json!({"pluginId": "fastqc_demo", "action": "add", "category": "QC"})
                            .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(json_body(upd).await["status"], "success");
    }

    #[tokio::test]
    async fn test_preview_text_table_archive_and_search() {
        let tmp = TempDir::new().unwrap();
        let out_dir = tmp.path().join("outputs");
        std::fs::create_dir_all(&out_dir).unwrap();

        let txt = out_dir.join("seq.fasta");
        {
            let mut f = std::fs::File::create(&txt).unwrap();
            for i in 0..5000 {
                writeln!(
                    f,
                    ">seq_{}\nACGTACGTACGT_{}",
                    i,
                    if i == 4321 { "TARGET_MOTIF" } else { "AAAA" }
                )
                .unwrap();
            }
        }
        let csv = out_dir.join("table.csv");
        std::fs::write(&csv, "col1,col2\n\"a,b\",123\nc,456\n").unwrap();
        let zip_f = out_dir.join("pack.zip");
        {
            let zf = std::fs::File::create(&zip_f).unwrap();
            let mut zw = zip::ZipWriter::new(zf);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("hello.txt", opts).unwrap();
            zw.write_all(b"line1\nline2\n").unwrap();
            zw.finish().unwrap();
        }

        let state = test_state(&tmp);
        let app = build_router(Arc::clone(&state));

        let open_txt = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/preview/open")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(json!({"path": txt, "kind": "text"}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        let tid = open_txt["id"].as_str().unwrap().to_string();

        let p0 = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/preview/page")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(json!({"id": tid, "page": 0}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(p0["startLine"], 1);
        assert!(p0["text"].as_str().unwrap().contains(">seq_0"));

        let search_res = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/preview/search")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(
                            json!({"id": tid, "query": "TARGET_MOTIF"}).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(search_res["matches"].as_array().unwrap().len(), 1);
        assert_eq!(search_res["matches"][0]["line"], 8644);

        let open_csv = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/preview/open")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(
                            json!({"path": csv, "kind": "table"}).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        let cid = open_csv["id"].as_str().unwrap().to_string();
        let cp0 = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/preview/page")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(json!({"id": cid, "page": 0}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(cp0["header"], json!(["col1", "col2"]));
        assert_eq!(cp0["rows"][0], json!(["a,b", "123"]));

        let open_zip = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/preview/open")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(
                            json!({"path": zip_f, "kind": "archive"}).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        let zid = open_zip["id"].as_str().unwrap().to_string();
        let zlist = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/preview/page")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(
                            json!({"id": zid, "page": {"action": "list", "page": 0}}).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(zlist["entries"][0]["name"], "hello.txt");
        let ztxt = json_body(
            app.oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/preview/page")
                    .header("Host", "127.0.0.1:5000")
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        json!({"id": zid, "page": {"action": "text", "entry": 0, "page": 0}})
                            .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(ztxt["text"], "line1\nline2\n");
    }

    #[test]
    fn test_plugin_archive_inspect_and_pack() {
        let tmp = TempDir::new().unwrap();
        let src_dir = tmp.path().join("my_plugin");
        std::fs::create_dir_all(&src_dir).unwrap();
        std::fs::write(
            src_dir.join("config.json"),
            json!({"id": "demo_plugin", "name": "Demo", "version": "1.0.0"}).to_string(),
        )
        .unwrap();
        std::fs::write(src_dir.join("run.sh"), "#!/bin/sh\necho ok\n").unwrap();

        let packed = tmp.path().join("demo.zip");
        let (cfg, count) = plugin_archive::pack_source(&src_dir, &packed).unwrap();
        assert_eq!(cfg["id"], "demo_plugin");
        assert_eq!(count, 2);

        let dest = tmp.path().join("installed").join("demo_plugin");
        let installed_cfg = plugin_archive::replace_plugin(Path::new(&packed), &dest).unwrap();
        assert_eq!(installed_cfg["id"], "demo_plugin");
        assert!(dest.join("run.sh").is_file());
    }

    // ---- Phase 2 Tests ----

    #[test]
    fn test_npipe_helpers_and_container_metrics() {
        assert_eq!(
            npipe_docker::wsl_bind_source(r"E:\data\reads_1.fq"),
            "/mnt/e/data/reads_1.fq"
        );
        assert_eq!(
            npipe_docker::wsl_bind_source("/workspace/out"),
            "/workspace/out"
        );

        let client = npipe_docker::OwnedEngineClient::new(r"\\.\pipe\pg-test", "owner-abc");
        let prepared = client.prepare_create_payload(json!({
            "Image": "ubuntu",
            "HostConfig": {
                "Binds": [r"C:\Users\demo\in:/data/in:ro"],
                "Mounts": [{"Type": "bind", "Source": r"D:\out", "Target": "/workspace"}]
            }
        }));
        assert_eq!(prepared["Labels"]["primigenius.owner"], "owner-abc");
        assert_eq!(
            prepared["HostConfig"]["Binds"][0],
            "/mnt/c/Users/demo/in:/data/in:ro"
        );
        assert_eq!(prepared["HostConfig"]["Mounts"][0]["Source"], "/mnt/d/out");

        // Multiplexed stream demuxer (one-shot + split chunk boundary stateful streaming)
        let mut frame = vec![1u8, 0, 0, 0, 0, 0, 0, 5];
        frame.extend_from_slice(b"hello");
        frame.extend_from_slice(&[2u8, 0, 0, 0, 0, 0, 0, 3]);
        frame.extend_from_slice(b"err");
        let demuxed = npipe_docker::demux_docker_stream(&frame);
        assert_eq!(demuxed.len(), 2);
        assert_eq!(&demuxed[0].1[..], b"hello");
        assert_eq!(&demuxed[1].1[..], b"err");

        let mut stateful = npipe_docker::DockerStreamDemuxer::new();
        let mut combined = Vec::new();
        for piece in [&frame[0..3], &frame[3..10], &frame[10..15], &frame[15..]] {
            combined.extend(stateful.push(piece));
        }
        combined.extend(stateful.finish());
        assert_eq!(combined.len(), 2);
        assert_eq!((combined[0].0, &combined[0].1[..]), (1, &b"hello"[..]));
        assert_eq!((combined[1].0, &combined[1].1[..]), (2, &b"err"[..]));

        let mut raw_demux = npipe_docker::DockerStreamDemuxer::new();
        let raw_chunks = raw_demux.push(b"plain TTY output line\n");
        assert_eq!(raw_chunks.len(), 1);
        assert_eq!(&raw_chunks[0].1[..], b"plain TTY output line\n");

        let stats = json!({
            "cpu_stats": {"cpu_usage": {"total_usage": 300}, "system_cpu_usage": 1000, "online_cpus": 4},
            "precpu_stats": {"cpu_usage": {"total_usage": 100}, "system_cpu_usage": 200},
            "memory_stats": {"usage": 52428800u64, "limit": 104857600u64},
            "networks": {"eth0": {"rx_bytes": 1024, "tx_bytes": 2048}},
            "blkio_stats": {"io_service_bytes_recursive": [{"op": "read", "value": 4096}, {"op": "write", "value": 512}]},
            "pids_stats": {"current": 7}
        });
        let m = container_metrics::container_metrics(&stats);
        assert_eq!(m["cpu_percent"], 100.0);
        assert_eq!(m["mem_usage_mb"], 50.0);
        assert_eq!(m["mem_limit_mb"], 100.0);
        assert_eq!(m["mem_percent"], 50.0);
        assert_eq!(m["net_rx_bytes"], 1024);
        assert_eq!(m["net_tx_bytes"], 2048);
        assert_eq!(m["blk_read_bytes"], 4096);
        assert_eq!(m["blk_write_bytes"], 512);
        assert_eq!(m["pids"], 7);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn test_npipe_mock_http_roundtrip() {
        use axum::{routing::get, Router};
        use hyper_util::rt::TokioIo;
        use tokio::net::windows::named_pipe::ServerOptions;

        let pipe_name = format!(r"\\.\pipe\primigenius-test-{}-control", uuid::Uuid::new_v4().simple());
        let server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&pipe_name)
            .unwrap();

        let srv_task = tokio::spawn(async move {
            server.connect().await.unwrap();
            let io = TokioIo::new(server);
            let app = Router::new().route(
                "/primigenius/runtime",
                get(|| async { Json(json!({"engine": "primigenius-libpod", "version": "5.8.2"})) }),
            );
            let hyper_svc = hyper::service::service_fn(move |req| {
                let mut app = app.clone();
                async move { tower::Service::call(&mut app, req).await }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, hyper_svc)
                .await;
        });

        let base_pipe = pipe_name.strip_suffix("-control").unwrap();
        let client = npipe_docker::OwnedEngineClient::new(base_pipe, "owner-test");
        let ping = client.ping_runtime(Duration::from_secs(3)).await.unwrap();
        assert_eq!(ping["engine"], "primigenius-libpod");
        assert_eq!(ping["version"], "5.8.2");
        let ping2 = client.ping_runtime(Duration::from_secs(3)).await.unwrap();
        assert_eq!(ping2["version"], "5.8.2");
        npipe_docker::clear_npipe_pool(base_pipe);
        let _ = srv_task.await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn test_npipe_control_rpcs_and_404_fallback() {
        use axum::{routing::post, Router};
        use hyper_util::rt::TokioIo;
        use tokio::net::windows::named_pipe::ServerOptions;

        let pipe_name = format!(r"\\.\pipe\primigenius-test-{}-control", uuid::Uuid::new_v4().simple());
        let first_server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&pipe_name)
            .unwrap();

        let pipe_clone = pipe_name.clone();
        let srv_task = tokio::spawn(async move {
            let app = Router::new()
                .route(
                    "/primigenius/fs/statfs",
                    post(|| async {
                        Json(json!({
                            "path": "/",
                            "total_bytes": 1024_u64 * 1024 * 100,
                            "used_bytes": 1024_u64 * 1024 * 25,
                            "avail_bytes": 1024_u64 * 1024 * 75,
                            "avail_kb": 1024_u64 * 75
                        }))
                    }),
                )
                .route(
                    "/primigenius/scratch/prepare",
                    post(|| async {
                        Json(json!({
                            "status": "SCRATCH_READY",
                            "path": "/var/lib/primigenius/scratch/id1/run1"
                        }))
                    }),
                )
                .route(
                    "/primigenius/scratch/cleanup",
                    post(|| async { Json(json!({ "ok": true })) }),
                )
                .route(
                    "/primigenius/rlibs/probe",
                    post(|| async { Json(json!({ "hit": true })) }),
                )
                .route(
                    "/primigenius/rlibs/prep",
                    post(|| async { Json(json!({ "status": "CACHE_HIT" })) }),
                )
                .route(
                    "/primigenius/rlibs/pre-mutate",
                    post(|| async { Json(json!({ "ok": true })) }),
                )
                .route(
                    "/primigenius/rlibs/commit",
                    post(|| async { Json(json!({ "ok": true })) }),
                )
                .route(
                    "/primigenius/reclaim-memory",
                    post(|| async {
                        Json(json!({
                            "reclaimed": true,
                            "before_reclaimable_kb": 600_000_u64,
                            "after_reclaimable_kb": 12_000_u64,
                            "freed_kb": 588_000_u64
                        }))
                    }),
                );

            let mut current = first_server;
            loop {
                if current.connect().await.is_err() {
                    break;
                }
                let connected = current;
                let io = TokioIo::new(connected);
                let app_c = app.clone();
                tokio::spawn(async move {
                    let hyper_svc = hyper::service::service_fn(move |req| {
                        let mut a = app_c.clone();
                        async move { tower::Service::call(&mut a, req).await }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(io, hyper_svc)
                        .await;
                });
                match ServerOptions::new().create(&pipe_clone) {
                    Ok(next) => current = next,
                    Err(_) => break,
                }
            }
        });

        let base_pipe = pipe_name.strip_suffix("-control").unwrap();
        let client = npipe_docker::OwnedEngineClient::new(base_pipe, "owner-test");

        let stat = client
            .fs_statfs("/", false, Duration::from_secs(3))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stat["avail_kb"], 1024 * 75);

        let scratch = client
            .scratch_prepare("id1", "run1", 1024, false, 60, Duration::from_secs(3))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(scratch["status"], "SCRATCH_READY");

        let clean = client
            .scratch_cleanup("id1", "run1", Duration::from_secs(3))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(clean["ok"], true);

        let hit = client
            .rlibs_probe("/var/lib/primigenius/r_libs_mirror/id1/r_libs", "abc", Duration::from_secs(3))
            .await
            .unwrap();
        assert_eq!(hit, Some(true));

        let prep = client
            .rlibs_prep("/var/lib/primigenius/r_libs_mirror/id1/r_libs", "abc", 1024, Duration::from_secs(3))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(prep["status"], "CACHE_HIT");

        let pre_mut = client
            .rlibs_pre_mutate("/var/lib/primigenius/r_libs_mirror/id1/r_libs", false, &[], Duration::from_secs(3))
            .await
            .unwrap();
        assert_eq!(pre_mut, Some(true));

        let commit = client
            .rlibs_commit("/var/lib/primigenius/r_libs_mirror/id1/r_libs", "abc", Duration::from_secs(3))
            .await
            .unwrap();
        assert_eq!(commit, Some(true));

        let reclaim = client
            .reclaim_memory(false, Duration::from_secs(3))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reclaim["reclaimed"], true);
        assert_eq!(reclaim["freed_kb"], 588_000);

        // Unregistered endpoint returns Ok(None) cleanly for 404 backward-compatible fallback.
        let fstrim = client
            .fs_fstrim("/", Duration::from_secs(3))
            .await
            .unwrap();
        assert!(fstrim.is_none());

        npipe_docker::clear_npipe_pool(base_pipe);
        srv_task.abort();
    }

    #[test]
    fn test_runtime_selection_and_uninstall_safety() {
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().join("podman-data");
        let cfg_dir = tmp.path().join("podman-config");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        let cfg = cfg_dir.join("machine-runtime.json");

        // Fresh install picks primigenius-stable
        let plan = runtime_selection::select_runtime("stable", &data, &cfg, Some(&[]));
        assert_eq!(plan.machine, "primigenius-stable");
        assert!(plan.pending);
        assert!(plan.error.is_empty());

        // Dev data directory is never eligible for removal by uninstall
        let dev_cfg = cfg_dir.clone();
        std::fs::write(
            dev_cfg.join("machine-runtime.json"),
            json!({
                "channel": "dev",
                "machine_name": "primigenius-dev",
                "wsl_distro_name": "podman-primigenius-dev",
                "data_dir": tmp.path().join("podman-data-dev").to_string_lossy()
            })
            .to_string(),
        )
        .unwrap();
        assert!(wsl_uninstall::removal_plan(tmp.path(), &[]).is_err());

        // Storage usage summary protects org.primigenius.r-version images
        let old = (Utc::now() - chrono::Duration::days(10)).to_rfc3339();
        let report = json!({
            "ImagesSize": 5000,
            "Images": [
                {"ImageID": "sha256:protected1", "Tag": "<none>", "Containers": 0, "UniqueSize": 1000, "Created": old},
                {"ImageID": "sha256:dangling1", "Tag": "<none>", "Containers": 0, "UniqueSize": 2500, "Created": old}
            ],
            "Containers": [
                {"Status": "exited", "RWSize": 400, "Created": old}
            ],
            "Volumes": []
        });
        let mut prot = HashSet::new();
        prot.insert("sha256:protected1".to_string());
        let sum = runtime_storage::summarize_usage(
            &report,
            Utc::now() - chrono::Duration::days(7),
            &prot,
        );
        assert_eq!(sum["dangling_images"], 1);
        assert_eq!(sum["stopped_containers"], 1);
        assert_eq!(sum["candidate_bytes"], 2900);
    }

    #[tokio::test]
    async fn test_podman_config_mirrors_and_storage_guards() {
        let tmp = TempDir::new().unwrap();
        let state = test_state(&tmp);
        let app = build_router(Arc::clone(&state));

        // Network profile GET -> auto, POST -> cn
        let r1 = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/podman/network-profile")
                        .header("Host", "127.0.0.1:5000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(r1["status"], "success");
        assert_eq!(r1["mode"], "auto");

        let r2 = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/podman/network-profile")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(json!({"mode": "cn"}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(r2["mode"], "cn");

        // Custom mirrors GET/POST
        let mset = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/podman/custom-mirrors")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(
                            json!({"mirrors": ["https://mirror.example.com/"]}).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(mset["mirrors"], json!(["mirror.example.com"]));

        // Storage maintenance rejects unconfirmed action with 400
        let unconf = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/podman/storage-maintenance")
                    .header("Host", "127.0.0.1:5000")
                    .header("Content-Type", "application/json")
                    .body(Body::from(json!({"action": "prune", "confirmed": false}).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unconf.status(), StatusCode::BAD_REQUEST);

        // Runtime status & check-podman return structured JSON
        let rs = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/podman/runtime-status")
                        .header("Host", "127.0.0.1:5000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(rs["status"], "success");
        assert!(rs["runtime"]["engine"].as_str() == Some("primigenius-libpod"));

        let chk = json_body(
            app.oneshot(
                Request::builder()
                    .uri("/check-podman")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
        )
        .await;
        assert!(matches!(chk["status"].as_str(), Some("success" | "error")));
    }

    // ---- Phase 3 Tests ----

    #[test]
    fn test_offline_r_recipe_sha256_matches_python_and_manifest() {
        assert_eq!(
            offline_r::r_custom_recipe_sha256(),
            "d029da6d09321aca1b701e3c9e327297ac38f6d4df8d7c15a99824893ce9b02e"
        );
        let tmp = TempDir::new().unwrap();
        let mpath = tmp.path().join("manifest.json");
        let sha_hex = "a".repeat(64);
        std::fs::write(
            &mpath,
            json!({
                "schema": 1,
                "recipe_sha256": offline_r::r_custom_recipe_sha256(),
                "image_id": format!("sha256:{}", sha_hex),
                "archive_sha256": sha_hex,
                "archive": "environment.tar.xz",
                "archive_bytes": 1024,
                "image_bytes": 2048,
                "required_free_bytes": 4096
            })
            .to_string(),
        )
        .unwrap();
        let parsed =
            offline_r::read_manifest(&mpath, &offline_r::r_custom_recipe_sha256()).unwrap();
        assert_eq!(parsed["archive"], "environment.tar.xz");
    }

    #[test]
    fn test_run_helpers_show_when_and_path_args() {
        let defs = vec![
            json!({"id": "mode", "type": "select", "default": "fast"}),
            json!({"id": "flag", "type": "checkbox", "default": true}),
            json!({"id": "threads", "type": "number", "default": 4}),
        ];
        let mut params = Map::new();
        params.insert("mode".into(), json!("accurate"));
        params.insert("threads".into(), json!(8));

        assert!(routes_run::evaluate_show_when(
            Some(&json!({"all": [{"param": "mode", "op": "eq", "value": "accurate"}, {"param": "flag", "op": "checked"}, {"param": "threads", "op": "gte", "value": 4}]})),
            &params,
            &defs
        ));
        assert!(!routes_run::evaluate_show_when(
            Some(&json!({"param": "mode", "op": "in", "value": ["fast", "ultra"]})),
            &params,
            &defs
        ));

        let mut arg_map = std::collections::HashMap::new();
        arg_map.insert("{reads}".to_string(), vec!["/data/mnt_0/a b.fq".to_string()]);
        let rendered = routes_run::render_linux_path_arguments(
            "tool --in {reads} && case $x in a) echo ok ;; esac",
            &arg_map,
        );
        let cleaned = routes_run::clean_command(&rendered);
        assert!(cleaned.contains("'/data/mnt_0/a b.fq'"));
        assert!(cleaned.contains(";;"));
    }

    #[tokio::test]
    async fn test_webapp_bridge_static_config_and_range_streaming() {
        let tmp = TempDir::new().unwrap();
        let pdir = tmp.path().join("plugins").join("linux").join("web_demo");
        std::fs::create_dir_all(&pdir).unwrap();
        std::fs::write(pdir.join("index.html"), "<h1>Hi</h1>").unwrap();
        std::fs::write(
            pdir.join("config.json"),
            json!({
                "id": "web_demo",
                "name": "Web Demo",
                "run_mode": "webapp",
                "webapp_entry": "index.html",
                "webapp_bridge": {
                    "enabled": true,
                    "allowed_roots": ["outputs", "plugin"],
                    "file_extensions": [".txt", ".vcf.gz"]
                }
            })
            .to_string(),
        )
        .unwrap();

        let data_file = tmp.path().join("outputs").join("sample.txt");
        std::fs::create_dir_all(data_file.parent().unwrap()).unwrap();
        std::fs::write(&data_file, b"0123456789ABCDEF").unwrap();

        let state = test_state(&tmp);
        let app = build_router(Arc::clone(&state));

        let html_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/plugin-webapp/web_demo/index.html")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(html_resp.status(), StatusCode::OK);

        let cfg = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/plugin-webapp-api/web_demo/bridge/config")
                        .header("Host", "127.0.0.1:5000")
                        .header("Origin", "http://127.0.0.1:5000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(cfg["bridge"]["enabled"], true);

        let reg = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/plugin-webapp-api/web_demo/bridge/register-files")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(json!({"paths": [data_file]}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        let file_url = reg["files"][0]["url"].as_str().unwrap().to_string();

        let range_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&file_url)
                    .header("Host", "127.0.0.1:5000")
                    .header("Range", "bytes=2-6")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
        let range_bytes = range_resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&range_bytes[..], b"23456");

        let bad_range = app
            .oneshot(
                Request::builder()
                    .uri(&file_url)
                    .header("Host", "127.0.0.1:5000")
                    .header("Range", "bytes=999-1000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_range.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    }

    #[tokio::test]
    async fn test_binary_setup_queue_and_r_routes() {
        let tmp = TempDir::new().unwrap();
        let pdir = tmp.path().join("plugins").join("linux").join("bin_tool");
        std::fs::create_dir_all(&pdir).unwrap();
        std::fs::write(
            pdir.join("config.json"),
            json!({
                "id": "bin_tool",
                "name": "Bin Tool",
                "local_binary": true,
                "binary_name": "mytool"
            })
            .to_string(),
        )
        .unwrap();

        let zip_path = tmp.path().join("tool.zip");
        {
            let zf = std::fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(zf);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("tool-1.0/mytool", opts).unwrap();
            zw.write_all(b"#!/bin/sh\necho 1.0\n").unwrap();
            zw.finish().unwrap();
        }

        // Seed an R plugin & package in r_libs
        let rdir = tmp.path().join("plugins").join("r").join("r_demo");
        std::fs::create_dir_all(&rdir).unwrap();
        std::fs::write(
            rdir.join("config.json"),
            json!({"id": "r_demo", "name": "R Demo", "type": "r", "script": "run.R", "packages": ["stats"]})
                .to_string(),
        )
        .unwrap();
        std::fs::write(
            rdir.join("run.R"),
            "library(ggplot2)\nrequire('dplyr')\n",
        )
        .unwrap();

        let state = test_state(&tmp);
        let dummy_pkg = state.r_libs_dir.join("fakePkg");
        std::fs::create_dir_all(&dummy_pkg).unwrap();
        std::fs::write(
            dummy_pkg.join("DESCRIPTION"),
            "Package: fakePkg\nVersion: 1.2.3\n",
        )
        .unwrap();

        let app = build_router(Arc::clone(&state));

        // 1. Setup plugin binary async + poll status
        let start_res = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/setup-plugin-binary-start")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(
                            json!({"pluginId": "bin_tool", "zipPath": zip_path}).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        let job_id = start_res["job_id"].as_str().unwrap().to_string();
        let mut final_status = String::new();
        for _ in 0..40 {
            let st = json_body(
                app.clone()
                    .oneshot(
                        Request::builder()
                            .uri(&format!("/setup-plugin-binary-status?job_id={}", job_id))
                            .header("Host", "127.0.0.1:5000")
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap(),
            )
            .await;
            final_status = st["job"]["status"].as_str().unwrap_or("").to_string();
            if final_status == "success" || final_status == "failed" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(final_status, "success");
        assert!(pdir.join("bin").join("mytool").is_file());

        // 2. Analysis queue config
        let qcfg = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/analysis/queue-config")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(json!({"max_concurrent": 4}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(qcfg["max_concurrent"], 4);

        // 3. R scan-deps, repo, list-packages, delete-packages, check-runtime
        let scan = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/r/scan-deps")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(json!({"pluginId": "r_demo"}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert!(scan["detected"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "ggplot2"));

        let list_pkgs = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/r/list-packages?refresh=1")
                        .header("Host", "127.0.0.1:5000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert!(list_pkgs["packages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["package"] == "fakePkg" && p["version"] == "1.2.3"));

        let del = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/r/delete-packages")
                        .header("Host", "127.0.0.1:5000")
                        .header("Content-Type", "application/json")
                        .body(Body::from(json!({"packages": ["fakePkg"]}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(del["deleted"], json!(["fakePkg"]));

        let chk_r = json_body(
            app.oneshot(
                Request::builder()
                    .uri("/r/check-runtime")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(chk_r["version"], "4.6.1");
        assert_eq!(chk_r["bioconductor_version"], "3.23");
    }

    #[tokio::test]
    async fn test_podman_list_images_swr_and_disk_snapshot() {
        let tmp = TempDir::new().unwrap();
        let state = test_state(&tmp);
        let stale_ts = std::time::Instant::now()
            .checked_sub(Duration::from_secs(30))
            .unwrap_or_else(std::time::Instant::now);
        *state.images_cache.lock().unwrap() = Some((
            json!({
                "status": "success",
                "images": [{ "repo": "cached/tool", "tag": "1.0" }],
            }),
            stale_ts,
        ));

        let app = build_router(Arc::clone(&state));
        let swr = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/podman/images")
                        .header("Host", "127.0.0.1:5000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(swr["status"], "success");
        assert_eq!(swr["refreshing"], true);
        assert_eq!(swr["images"][0]["repo"], "cached/tool");

        // Snapshot fallback while setup is running and engine is not ready yet
        *state.images_cache.lock().unwrap() = None;
        *state.podman_manager.engine_ready_cache.lock().unwrap() =
            Some((false, std::time::Instant::now()));
        state
            .podman_manager
            .async_setup_running
            .store(true, Ordering::SeqCst);
        if let Some(parent) = state.images_snapshot_file.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(
            &state.images_snapshot_file,
            json!({
                "status": "success",
                "images": [{ "repo": "snap/tool", "tag": "2.0" }],
            })
            .to_string(),
        )
        .unwrap();

        let snap_resp = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/podman/images")
                        .header("Host", "127.0.0.1:5000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(snap_resp["status"], "success");
        assert_eq!(snap_resp["refreshing"], true);
        assert_eq!(snap_resp["images"][0]["repo"], "snap/tool");

        // When not starting and engine unavailable, must return error instead of snapshot
        state
            .podman_manager
            .async_setup_running
            .store(false, Ordering::SeqCst);
        let err_resp = json_body(
            app.oneshot(
                Request::builder()
                    .uri("/podman/images")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(err_resp["status"], "error");
    }

    #[tokio::test]
    async fn test_podman_info_swr_and_containers_fresh_cache() {
        let tmp = TempDir::new().unwrap();
        let state = test_state(&tmp);
        *state.podman_manager.engine_ready_cache.lock().unwrap() =
            Some((true, std::time::Instant::now()));
        *state.containers_cache.lock().unwrap() = Some((
            json!({
                "status": "success",
                "containers": [{ "id": "abc123", "name": "demo" }],
            }),
            std::time::Instant::now(),
        ));
        *state.podman_info_cache.lock().unwrap() = Some((
            json!({
                "status": "success",
                "server_version": "5.0.0",
                "images_count": 3,
            }),
            std::time::Instant::now(),
        ));

        let app = build_router(Arc::clone(&state));
        let c_resp = json_body(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/podman/containers?fresh=1")
                        .header("Host", "127.0.0.1:5000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(c_resp["status"], "success");
        assert_eq!(c_resp["containers"][0]["id"], "abc123");

        let info_resp = json_body(
            app.oneshot(
                Request::builder()
                    .uri("/podman/info")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(info_resp["status"], "success");
        assert_eq!(info_resp["server_version"], "5.0.0");
        assert_eq!(info_resp["images_count"], 3);
    }

    #[test]
    fn test_npipe_pool_clear_noop_safe() {
        npipe_docker::clear_npipe_pool(r"\\.\pipe\primigenius-test");
    }

    #[test]
    fn test_frozen_layout_and_install_dir_dev_vs_legacy() {
        let tmp = TempDir::new().unwrap();

        // 1. Cargo dev target/debug layout even if resources/ exists nearby: must NOT count as frozen
        let cargo_debug = tmp.path().join("target").join("debug");
        std::fs::create_dir_all(cargo_debug.join("resources").join("runtime")).unwrap();
        std::fs::write(cargo_debug.join("resources").join("runtime").join("manifest.json"), "{}").unwrap();
        assert!(!config::is_frozen_layout(&cargo_debug));

        // 2. Electron resources/backend layout: <root>/resources/backend/app.exe
        let legacy_root = tmp.path().join("legacy");
        let legacy_backend = legacy_root.join("resources").join("backend");
        std::fs::create_dir_all(&legacy_backend).unwrap();
        assert!(config::is_frozen_layout(&legacy_backend));
        assert_eq!(config::infer_install_dir(&legacy_backend, true), legacy_root);
    }

    #[tokio::test]
    async fn test_wslconfig_auto_memory_reclaim_merge_and_endpoint() {
        // 1. Empty config creates [experimental]\r\nautoMemoryReclaim=gradual
        let (created, changed1) = runtime_storage::merge_wslconfig_auto_memory_reclaim("", "gradual");
        assert!(changed1);
        assert_eq!(
            runtime_storage::parse_wsl_auto_memory_reclaim(&created).as_deref(),
            Some("gradual")
        );

        // 2. Existing [wsl2] section & comments are preserved verbatim
        let existing_wsl2 = "# user config\r\n[wsl2]\r\nmemory=16GB\r\nprocessors=8\r\n";
        let (merged_wsl2, changed2) =
            runtime_storage::merge_wslconfig_auto_memory_reclaim(existing_wsl2, "gradual");
        assert!(changed2);
        assert!(merged_wsl2.contains("# user config\r\n[wsl2]\r\nmemory=16GB\r\nprocessors=8\r\n"));
        assert!(merged_wsl2.contains("[experimental]\r\nautoMemoryReclaim=gradual\r\n"));
        assert_eq!(
            runtime_storage::parse_wsl_auto_memory_reclaim(&merged_wsl2).as_deref(),
            Some("gradual")
        );

        // 3. Existing [experimental] section gets inserted inside without duplicate header
        let existing_exp = "[wsl2]\nmemory=12GB\n\n[experimental]\nsparseVhd=true\n";
        let (merged_exp, changed3) =
            runtime_storage::merge_wslconfig_auto_memory_reclaim(existing_exp, "gradual");
        assert!(changed3);
        assert_eq!(merged_exp.matches("[experimental]").count(), 1);
        assert!(merged_exp.contains("sparseVhd=true\nautoMemoryReclaim=gradual\n"));

        // 4. Existing disabled is updated in-place; dropcache/gradual stays untouched
        let tmp = TempDir::new().unwrap();
        let cfg_path = tmp.path().join(".wslconfig");
        std::fs::write(&cfg_path, "[experimental]\nautoMemoryReclaim=disabled\n").unwrap();
        let res_updated = runtime_storage::enable_wsl_memory_reclaim_at(&cfg_path);
        assert_eq!(res_updated["memory_reclaim_enabled"], true);
        assert_eq!(res_updated["already_enabled"], false);
        assert_eq!(res_updated["memory_reclaim_mode"], "gradual");
        assert_eq!(
            runtime_storage::parse_wsl_auto_memory_reclaim(
                &std::fs::read_to_string(&cfg_path).unwrap()
            )
            .as_deref(),
            Some("gradual")
        );

        let dropcache_txt = "[experimental]\nautoMemoryReclaim=dropcache # keep user setting\n";
        std::fs::write(&cfg_path, dropcache_txt).unwrap();
        let res_keep = runtime_storage::enable_wsl_memory_reclaim_at(&cfg_path);
        assert_eq!(res_keep["memory_reclaim_enabled"], true);
        assert_eq!(res_keep["already_enabled"], true);
        assert_eq!(res_keep["memory_reclaim_mode"], "dropcache");
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), dropcache_txt);

        // 5. Endpoint rejects unconfirmed memory_reclaim with 400 BAD_REQUEST
        let state = test_state(&tmp);
        let app = build_router(state);
        let unconf = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/podman/storage-maintenance")
                    .header("Host", "127.0.0.1:5000")
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        json!({"action": "memory_reclaim", "confirmed": false}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unconf.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn plugin_registry_debounce_and_explicit_invalidation() {
        let tmp = TempDir::new().unwrap();
        let pdir = tmp.path().join("plugins").join("linux").join("plug_a");
        std::fs::create_dir_all(&pdir).unwrap();
        std::fs::write(
            pdir.join("config.json"),
            json!({ "id": "plug_a", "name": "Plug A" }).to_string(),
        )
        .unwrap();

        let state = test_state(&tmp);
        assert!(state.plugin_registry.load_all_plugins().contains_key("plug_a"));

        // Add plug_b on disk within the 1.5s debounce window: debounced read skips rescan.
        let pdir_b = tmp.path().join("plugins").join("linux").join("plug_b");
        std::fs::create_dir_all(&pdir_b).unwrap();
        std::fs::write(
            pdir_b.join("config.json"),
            json!({ "id": "plug_b", "name": "Plug B" }).to_string(),
        )
        .unwrap();
        assert!(!state.plugin_registry.load_all_plugins().contains_key("plug_b"));

        // Explicit invalidation clears debounce immediately.
        state.plugin_registry.invalidate_plugin_cache();
        assert!(state.plugin_registry.load_all_plugins().contains_key("plug_b"));
    }

    #[tokio::test]
    async fn r_list_packages_swr_and_force_refresh() {
        let tmp = TempDir::new().unwrap();
        let state = test_state(&tmp);
        let pkg_a = state.r_libs_dir.join("AlphaPkg");
        std::fs::create_dir_all(&pkg_a).unwrap();
        std::fs::write(pkg_a.join("DESCRIPTION"), "Package: AlphaPkg\nVersion: 1.0.0\n").unwrap();

        let app = build_router(Arc::clone(&state));
        let r1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/r/list-packages")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::OK);
        let j1 = json_body(r1).await;
        let has_alpha = j1["packages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["package"] == "AlphaPkg");
        assert!(has_alpha);

        // Add BetaPkg on disk: cached hit stays valid until refresh=1.
        let pkg_b = state.r_libs_dir.join("BetaPkg");
        std::fs::create_dir_all(&pkg_b).unwrap();
        std::fs::write(pkg_b.join("DESCRIPTION"), "Package: BetaPkg\nVersion: 2.0.0\n").unwrap();

        let r2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/r/list-packages")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let j2 = json_body(r2).await;
        assert!(!j2["packages"].as_array().unwrap().iter().any(|p| p["package"] == "BetaPkg"));

        let r3 = app
            .oneshot(
                Request::builder()
                    .uri("/r/list-packages?refresh=1")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let j3 = json_body(r3).await;
        assert!(j3["packages"].as_array().unwrap().iter().any(|p| p["package"] == "BetaPkg"));
    }

    #[tokio::test]
    async fn r_scan_deps_preserves_github_specs_and_repo_status_includes_binary_fields() {
        let tmp = TempDir::new().unwrap();
        let state = test_state(&tmp);
        let plug_dir = state.paths.plugins_dir.join("r").join("r_monocle_demo");
        std::fs::create_dir_all(&plug_dir).unwrap();
        std::fs::write(
            plug_dir.join("config.json"),
            r#"{"id":"r_monocle_demo","name":"Monocle Demo","type":"r","script":"run.R","packages":["github::cole-trapnell-lab/monocle3"]}"#,
        )
        .unwrap();
        std::fs::write(
            plug_dir.join("run.R"),
            "library(monocle3)\nlibrary(ggplot2)\n",
        )
        .unwrap();
        state.plugin_registry.invalidate_plugin_cache();

        let app = build_router(Arc::clone(&state));
        let scan_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/r/scan-deps")
                    .header("Host", "127.0.0.1:5000")
                    .header("Content-Type", "application/json")
                    .body(Body::from(r#"{"pluginId":"r_monocle_demo"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(scan_resp.status(), StatusCode::OK);
        let sj = json_body(scan_resp).await;
        let pkgs: Vec<String> = sj["packages"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str().map(ToString::to_string))
            .collect();
        assert!(pkgs.contains(&"github::cole-trapnell-lab/monocle3".to_string()));
        assert!(pkgs.contains(&"ggplot2".to_string()));
        assert!(!pkgs.contains(&"monocle3".to_string()));

        let repo_resp = app
            .oneshot(
                Request::builder()
                    .uri("/r/repo")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(repo_resp.status(), StatusCode::OK);
        let rj = json_body(repo_resp).await;
        assert_eq!(rj["binary_enabled"], true);
        assert!(rj["binary_repos"].is_array());
    }

    #[tokio::test]
    async fn r_list_packages_classifies_ecosystem_deps_and_tracks_plugin_changes() {
        let tmp = TempDir::new().unwrap();
        let state = test_state(&tmp);

        let write_pkg = |name: &str, desc: &str| {
            let p = state.r_libs_dir.join(name);
            std::fs::create_dir_all(&p).unwrap();
            std::fs::write(p.join("DESCRIPTION"), desc).unwrap();
        };
        write_pkg(
            "ComplexHeatmap",
            "Package: ComplexHeatmap\nVersion: 2.28.0\nImports: IRanges, methods\nSuggests: magick\n",
        );
        write_pkg(
            "IRanges",
            "Package: IRanges\nVersion: 2.46.0\nDepends: S4Vectors (>= 0.50.0)\n",
        );
        write_pkg(
            "S4Vectors",
            "Package: S4Vectors\nVersion: 0.50.3\nImports: methods\n",
        );
        write_pkg("svglite", "Package: svglite\nVersion: 2.1.3\n");
        write_pkg("orphanPkg", "Package: orphanPkg\nVersion: 1.0.0\n");
        write_pkg("magick", "Package: magick\nVersion: 2.8.0\n");

        let plug_dir = state.paths.plugins_dir.join("r").join("heatmap_demo");
        std::fs::create_dir_all(&plug_dir).unwrap();
        std::fs::write(
            plug_dir.join("config.json"),
            r#"{"id":"heatmap_demo","name":{"zh":"热图分析","en":"Heatmap"},"type":"r","script":"run.R","packages":["ComplexHeatmap"]}"#,
        )
        .unwrap();
        state.plugin_registry.invalidate_plugin_cache();

        let app = build_router(Arc::clone(&state));
        let r1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/r/list-packages")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::OK);
        let j1 = json_body(r1).await;
        let find_pkg = |val: &Value, name: &str| -> Value {
            val["packages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["package"] == name)
                .cloned()
                .unwrap()
        };

        assert_eq!(find_pkg(&j1, "ComplexHeatmap")["role"], "plugin_direct");
        assert_eq!(find_pkg(&j1, "IRanges")["role"], "plugin_dep");
        assert_eq!(find_pkg(&j1, "S4Vectors")["role"], "plugin_dep");
        assert_eq!(find_pkg(&j1, "S4Vectors")["required_by"][0], "热图分析");
        assert_eq!(find_pkg(&j1, "svglite")["role"], "plugin_dep");
        assert_eq!(find_pkg(&j1, "svglite")["required_by"][0], "PrimiGenius SVG");
        assert_eq!(find_pkg(&j1, "orphanPkg")["role"], "standalone");
        assert_eq!(find_pkg(&j1, "magick")["role"], "standalone");

        // Deleting the plugin immediately reclassifies its deps to standalone even without refresh=1
        std::fs::remove_dir_all(&plug_dir).unwrap();
        state.plugin_registry.invalidate_plugin_cache();

        let r2 = app
            .oneshot(
                Request::builder()
                    .uri("/r/list-packages")
                    .header("Host", "127.0.0.1:5000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let j2 = json_body(r2).await;
        assert_eq!(find_pkg(&j2, "ComplexHeatmap")["role"], "standalone");
        assert_eq!(find_pkg(&j2, "IRanges")["role"], "standalone");
        assert_eq!(find_pkg(&j2, "S4Vectors")["role"], "standalone");
        assert_eq!(find_pkg(&j2, "svglite")["role"], "plugin_dep");
    }
}
