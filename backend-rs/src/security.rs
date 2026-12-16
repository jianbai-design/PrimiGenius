use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderValue, Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use url::Url;

use crate::config::{constant_time_eq, AppState};

pub fn extract_desktop_token(req: &Request<Body>) -> Option<String> {
    if let Some(val) = req
        .headers()
        .get("X-PrimiGenius-Desktop")
        .and_then(|v| v.to_str().ok())
    {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(query) = req.uri().query() {
        for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
            if k == "_pg_token" {
                let trimmed = v.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

pub fn has_valid_desktop_token(state: &AppState, req: &Request<Body>) -> bool {
    let configured = state.desktop_token();
    if configured.is_empty() {
        return false;
    }
    let Some(provided) = extract_desktop_token(req) else {
        return false;
    };
    constant_time_eq(configured.as_bytes(), provided.as_bytes())
}

pub fn is_valid_desktop_token_header(state: &AppState, headers: &axum::http::HeaderMap) -> bool {
    let configured = state.desktop_token();
    if configured.is_empty() {
        return false;
    }
    let provided = headers
        .get("X-PrimiGenius-Desktop")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim())
        .unwrap_or("");
    !provided.is_empty() && constant_time_eq(configured.as_bytes(), provided.as_bytes())
}

fn json_error(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "status": "error", "message": msg }))).into_response()
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().trim_start_matches('[').trim_end_matches(']');
    matches!(h, "127.0.0.1" | "localhost" | "::1")
}

fn parse_host_and_port(raw_host: &str) -> Option<(String, Option<u16>)> {
    let trimmed = raw_host.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url = Url::parse(&format!("http://{}", trimmed)).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    Some((host, url.port()))
}

struct StorageWorkGuard {
    state: Arc<AppState>,
}

impl Drop for StorageWorkGuard {
    fn drop(&mut self) {
        self.state
            .storage_work_requests
            .fetch_sub(1, Ordering::SeqCst);
        let elapsed_ms = self.state.started_at.elapsed().as_millis() as u64;
        self.state
            .storage_last_work_ms
            .store(elapsed_ms, Ordering::Relaxed);
    }
}

pub async fn guard_runtime_and_headers(
    State(state): State<Arc<AppState>>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();

    // 1. Validate local Host header
    let host_header = req
        .headers()
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let Some((req_host, req_port)) = parse_host_and_port(host_header) else {
        return json_error(StatusCode::FORBIDDEN, "Local API host required");
    };
    if !is_loopback_host(&req_host) {
        return json_error(StatusCode::FORBIDDEN, "Local API host required");
    }

    // 2. Origin & desktop session token checks
    let origin = req
        .headers()
        .get(axum::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_string();
    let sec_fetch_site = req
        .headers()
        .get("Sec-Fetch-Site")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let has_sec_fetch_mode = req.headers().get("Sec-Fetch-Mode").is_some();

    let desktop_token_configured = !state.desktop_token().is_empty();
    let valid_token = has_valid_desktop_token(&state, &req);

    if origin == "null" {
        if desktop_token_configured && !valid_token {
            return json_error(
                StatusCode::FORBIDDEN,
                "Null-origin request requires desktop session token",
            );
        }
        if sec_fetch_site == "cross-site" && !valid_token {
            return json_error(StatusCode::FORBIDDEN, "Cross-site null-origin request denied");
        }
    } else if !origin.is_empty() {
        let Ok(parsed) = Url::parse(&origin) else {
            return json_error(StatusCode::FORBIDDEN, "Invalid local API origin");
        };
        if parsed.scheme() != "file" {
            let origin_host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
            if !matches!(parsed.scheme(), "http" | "https")
                || !is_loopback_host(&origin_host)
                || parsed.port() != req_port
            {
                return json_error(StatusCode::FORBIDDEN, "Cross-origin control request denied");
            }
        }
    }

    if desktop_token_configured
        && matches!(
            method,
            Method::POST | Method::PUT | Method::DELETE | Method::PATCH
        )
        && !valid_token
        && (!origin.is_empty() || !sec_fetch_site.is_empty() || has_sec_fetch_mode)
    {
        return json_error(StatusCode::FORBIDDEN, "Desktop session token required");
    }

    // 3. Shutdown check
    if state.shutdown_requested.load(Ordering::SeqCst)
        && method == Method::POST
        && path != "/podman/shutdown"
    {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Application is stopping tasks",
        );
    }

    // 4. Runtime storage maintenance check
    let runtime_work = method == Method::POST
        && (path.starts_with("/podman/")
            || path.starts_with("/setup-plugin-binary")
            || matches!(
                path.as_str(),
                "/run-plugin"
                    | "/stop-container"
                    | "/r/run-script"
                    | "/r/prepare-runtime"
                    | "/r/cleanup-previous-runtime"
                    | "/r/install-packages"
                    | "/r/delete-packages"
            ))
        && !matches!(
            path.as_str(),
            "/podman/runtime-status"
                | "/podman/storage-maintenance"
                | "/podman/shutdown"
                | "/podman/suspend"
        );

    let _storage_guard = if runtime_work {
        let _lock = state.storage_lock.lock().unwrap();
        if state.storage_maintenance.load(Ordering::SeqCst) {
            return (
                StatusCode::CONFLICT,
                Json(json!({
                    "status": "busy",
                    "message": "Runtime storage maintenance is in progress"
                })),
            )
                .into_response();
        }
        state.storage_work_requests.fetch_add(1, Ordering::SeqCst);
        Some(StorageWorkGuard {
            state: Arc::clone(&state),
        })
    } else {
        None
    };

    let mut resp = next.run(req).await;

    if path.starts_with("/logs/")
        || path.starts_with("/podman/")
        || path.starts_with("/r/install-status")
    {
        let headers = resp.headers_mut();
        headers
            .entry(axum::http::header::CACHE_CONTROL)
            .or_insert_with(|| {
                HeaderValue::from_static("no-cache, no-store, must-revalidate")
            });
        headers
            .entry(axum::http::header::PRAGMA)
            .or_insert_with(|| HeaderValue::from_static("no-cache"));
        headers
            .entry("X-Accel-Buffering")
            .or_insert_with(|| HeaderValue::from_static("no"));
    }

    resp
}
