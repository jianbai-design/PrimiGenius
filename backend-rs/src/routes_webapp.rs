use std::collections::HashSet;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::stream::unfold;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use url::form_urlencoded::byte_serialize;
use url::Url;
use uuid::Uuid;

use crate::config::{is_subpath, resolve_real_path, slash_path, AppState};

fn percent_encode(s: &str) -> String {
    byte_serialize(s.as_bytes()).collect()
}

fn static_mime_for_ext(filename: &str) -> &'static str {
    let ext = Path::new(filename)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "application/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "eot" => "application/vnd.ms-fontobject",
        "csv" => "text/csv; charset=utf-8",
        "txt" | "tree" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn webapp_bridge_enabled(cfg: &Value) -> bool {
    cfg.get("run_mode").and_then(Value::as_str) == Some("webapp")
        && cfg
            .get("webapp_bridge")
            .and_then(|b| b.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
}

fn get_webapp_bridge_cfg(state: &AppState, plugin_id: &str) -> Result<Value, (StatusCode, Value)> {
    let Some(cfg) = state.plugin_registry.get_plugin_config(plugin_id) else {
        return Err((
            StatusCode::NOT_FOUND,
            json!({ "status": "error", "message": "Plugin not found" }),
        ));
    };
    if !webapp_bridge_enabled(&cfg) {
        return Err((
            StatusCode::FORBIDDEN,
            json!({ "status": "error", "message": "WebApp bridge is not enabled for this plugin" }),
        ));
    }
    Ok(cfg)
}

fn is_local_webapp_request(headers: &HeaderMap) -> bool {
    let expected_port: u16 = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .and_then(|h| h.rsplit_once(':'))
        .and_then(|(_, p)| p.parse::<u16>().ok())
        .unwrap_or(0);
    if expected_port == 0 {
        return false;
    }
    for key in ["origin", "referer"] {
        if let Some(raw) = headers.get(key).and_then(|v| v.to_str().ok()) {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(parsed) = Url::parse(trimmed) else {
                return false;
            };
            let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
            let port = parsed.port_or_known_default().unwrap_or(0);
            if !matches!(host.as_str(), "127.0.0.1" | "localhost") || port != expected_port {
                return false;
            }
        }
    }
    true
}

fn webapp_allowed_roots(state: &AppState, cfg: &Value) -> Vec<PathBuf> {
    let bridge = cfg.get("webapp_bridge");
    let root_keys: Vec<String> = bridge
        .and_then(|b| b.get("allowed_roots"))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
        .unwrap_or_else(|| vec!["outputs".into(), "plugin".into()]);

    let plugin_dir = cfg
        .get("plugin_dir")
        .and_then(Value::as_str)
        .unwrap_or("");
    let cache_dir = cfg.get("cache_dir").and_then(Value::as_str).unwrap_or("");

    let mut roots = Vec::new();
    for key in root_keys {
        let mapped: Option<PathBuf> = match key.as_str() {
            "outputs" => Some(state.paths.user_docs.clone()),
            "app" => Some(state.paths.app_install_dir.clone()),
            "plugins" => Some(state.paths.plugins_dir.clone()),
            "plugin" => (!plugin_dir.is_empty()).then(|| PathBuf::from(plugin_dir)),
            "cache" => (!cache_dir.is_empty() && !plugin_dir.is_empty())
                .then(|| PathBuf::from(plugin_dir).join(cache_dir)),
            other => (!other.is_empty()).then(|| PathBuf::from(other)),
        };
        if let Some(r) = mapped {
            roots.push(resolve_real_path(&r));
        }
    }
    if let Some(extra_arr) = bridge
        .and_then(|b| b.get("allowed_paths"))
        .and_then(Value::as_array)
    {
        for item in extra_arr {
            if let Some(s) = item.as_str().filter(|s| !s.is_empty()) {
                roots.push(resolve_real_path(Path::new(s)));
            }
        }
    }
    roots
}

fn webapp_file_extension_allowed(cfg: &Value, path: &Path) -> bool {
    let Some(exts) = cfg
        .get("webapp_bridge")
        .and_then(|b| b.get("file_extensions"))
        .and_then(Value::as_array)
    else {
        return true;
    };
    if exts.is_empty() {
        return true;
    }
    let normalized: HashSet<String> = exts
        .iter()
        .filter_map(Value::as_str)
        .map(|e| {
            let l = e.to_ascii_lowercase();
            if l.starts_with('.') {
                l
            } else {
                format!(".{}", l)
            }
        })
        .collect();
    let lower_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    normalized.iter().any(|ext| lower_name.ends_with(ext))
}

fn webapp_file_allowed(state: &AppState, cfg: &Value, path: &Path) -> Result<(), String> {
    if !path.is_file() {
        return Err("File not found".to_string());
    }
    if !webapp_file_extension_allowed(cfg, path) {
        return Err("File extension is not allowed for this webapp bridge".to_string());
    }
    let roots = webapp_allowed_roots(state, cfg);
    if roots.iter().any(|r| is_subpath(path, r, true)) {
        return Ok(());
    }
    if cfg
        .get("webapp_bridge")
        .and_then(|b| b.get("allow_user_paths"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Ok(());
    }
    Err("Access denied".to_string())
}

fn webapp_file_mime(path: &Path) -> &'static str {
    let lower = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if [
        ".vcf", ".bed", ".gff", ".gff3", ".gtf", ".sam", ".fasta", ".fa", ".fai", ".txt", ".tsv",
        ".csv",
    ]
    .iter()
    .any(|e| lower.ends_with(e))
    {
        return "text/plain";
    }
    if lower.ends_with(".json") {
        return "application/json";
    }
    if lower.ends_with(".html") || lower.ends_with(".htm") {
        return "text/html";
    }
    if lower.ends_with(".js") {
        return "application/javascript";
    }
    if lower.ends_with(".css") {
        return "text/css";
    }
    if lower.ends_with(".png") {
        return "image/png";
    }
    if lower.ends_with(".svg") {
        return "image/svg+xml";
    }
    "application/octet-stream"
}

fn find_python_executable() -> Option<PathBuf> {
    for cand in ["python", "python3"] {
        if let Ok(p) = std::env::var("PATH") {
            for dir in std::env::split_paths(&p) {
                let exe = if cfg!(windows) {
                    dir.join(format!("{}.exe", cand))
                } else {
                    dir.join(cand)
                };
                if exe.is_file() {
                    return Some(exe);
                }
            }
        }
    }
    None
}

pub async fn serve_plugin_webapp(
    State(state): State<Arc<AppState>>,
    AxumPath((plugin_id, filename)): AxumPath<(String, String)>,
) -> Response {
    let Some(cfg) = state.plugin_registry.get_plugin_config(&plugin_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "Plugin not found" })),
        )
            .into_response();
    };
    let plugin_dir_str = cfg.get("plugin_dir").and_then(Value::as_str).unwrap_or("");
    let plugin_dir = Path::new(plugin_dir_str);
    if plugin_dir_str.is_empty() || !plugin_dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "Plugin directory not found" })),
        )
            .into_response();
    }
    let rel = filename.trim_start_matches('/');
    let safe_path = resolve_real_path(&plugin_dir.join(rel));
    if !is_subpath(&safe_path, plugin_dir, false) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "message": "Access denied" })),
        )
            .into_response();
    }
    if !safe_path.is_file() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "File not found" })),
        )
            .into_response();
    }
    let mime = static_mime_for_ext(rel);
    match tokio::fs::read(&safe_path).await {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", mime)
            .body(Body::from(bytes))
            .unwrap()
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "status": "error", "message": e.to_string() })),
        )
            .into_response(),
    }
}

pub async fn plugin_webapp_bridge_config(
    State(state): State<Arc<AppState>>,
    AxumPath(plugin_id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    let cfg = match get_webapp_bridge_cfg(&state, &plugin_id) {
        Ok(c) => c,
        Err((code, v)) => return (code, Json(v)).into_response(),
    };
    if !is_local_webapp_request(&headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "message": "Cross-origin bridge request denied" })),
        )
            .into_response();
    }
    let bridge = cfg.get("webapp_bridge").cloned().unwrap_or_else(|| json!({}));
    let mut tasks: Vec<String> = bridge
        .get("tasks")
        .and_then(Value::as_object)
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    tasks.sort();

    Json(json!({
        "status": "success",
        "pluginId": cfg.get("id").and_then(Value::as_str).unwrap_or(&plugin_id),
        "bridge": {
            "enabled": webapp_bridge_enabled(&cfg),
            "allowUserPaths": bridge.get("allow_user_paths").and_then(Value::as_bool).unwrap_or(false),
            "allowedRoots": bridge.get("allowed_roots").cloned().unwrap_or_else(|| json!(["outputs", "plugin"])),
            "fileExtensions": bridge.get("file_extensions").cloned().unwrap_or_else(|| json!([])),
            "maxRegisterFiles": bridge.get("max_register_files").and_then(Value::as_u64).unwrap_or(64),
            "supportsRange": true,
            "tasks": tasks,
        },
        "paths": {
            "outputsDir": slash_path(&state.paths.user_docs),
            "appInstallDir": slash_path(&state.paths.app_install_dir),
            "pluginDir": cfg.get("plugin_dir").and_then(Value::as_str).unwrap_or("").replace('\\', "/"),
        }
    }))
    .into_response()
}

pub async fn plugin_webapp_bridge_client(
    State(state): State<Arc<AppState>>,
    AxumPath(plugin_id): AxumPath<String>,
) -> Response {
    if let Err((code, payload)) = get_webapp_bridge_cfg(&state, &plugin_id) {
        let msg = payload
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("WebApp bridge unavailable");
        let js_err = format!("console.error({});", serde_json::to_string(msg).unwrap_or_default());
        return Response::builder()
            .status(code)
            .header("Content-Type", "application/javascript")
            .body(Body::from(js_err))
            .unwrap();
    }

    let pid_json = serde_json::to_string(&plugin_id).unwrap_or_else(|_| "\"\"".into());
    let js = format!(
        r#"(function() {{
  const pluginId = {pid_json};
  const base = `/plugin-webapp-api/${{encodeURIComponent(pluginId)}}/bridge`;
  async function requestJson(path, options) {{
    const response = await fetch(base + path, Object.assign({{ credentials: 'same-origin' }}, options || {{}}));
    let payload = {{}};
    try {{ payload = await response.json(); }} catch (_) {{}}
    if (!response.ok || payload.status === 'error') {{
      throw new Error(payload.message || `WebApp bridge request failed (${{response.status}})`);
    }}
    return payload;
  }}
  const bridge = {{
    pluginId,
    config: () => requestJson('/config'),
    pickFiles: (options) => new Promise((resolve, reject) => {{
      if (!window.parent || window.parent === window) {{
        reject(new Error('Native file picker is available only inside the PrimiGenius desktop webapp frame'));
        return;
      }}
      const requestId = `${{Date.now()}}-${{Math.random().toString(36).slice(2)}}`;
      const timeoutMs = Math.max(1000, Math.min(Number(options && options.timeoutMs) || 120000, 300000));
      let timer = null;
      const cleanup = () => {{
        if (timer) window.clearTimeout(timer);
        window.removeEventListener('message', onMessage);
      }};
      const onMessage = (event) => {{
        const data = event && event.data ? event.data : {{}};
        if (!data || data.type !== 'primigenius:webapp:pickFiles:response' || data.requestId !== requestId) return;
        cleanup();
        if (!data.ok) {{
          reject(new Error(data.message || 'Native file picker failed'));
          return;
        }}
        resolve(data.result || {{ canceled: true, filePaths: [] }});
      }};
      timer = window.setTimeout(() => {{
        cleanup();
        reject(new Error('Native file picker timed out'));
      }}, timeoutMs);
      window.addEventListener('message', onMessage);
      window.parent.postMessage({{
        type: 'primigenius:webapp:pickFiles',
        requestId,
        pluginId,
        options: options || {{}}
      }}, '*');
    }}),
    registerPaths: (paths) => requestJson('/register-files', {{
      method: 'POST',
      headers: {{ 'Content-Type': 'application/json' }},
      body: JSON.stringify({{ paths: Array.isArray(paths) ? paths : [paths] }})
    }}),
    registerPath: async (path) => {{
      const result = await bridge.registerPaths([path]);
      const file = result.files && result.files[0];
      if (!file) {{
        const first = result.errors && result.errors[0];
        throw new Error((first && first.message) || 'File could not be registered');
      }}
      return file;
    }},
    runTask: (taskId, payload) => requestJson(`/tasks/${{encodeURIComponent(taskId)}}`, {{
      method: 'POST',
      headers: {{ 'Content-Type': 'application/json' }},
      body: JSON.stringify(payload || {{}})
    }}),
    fileUrl: (token, name) => `/plugin-webapp-data/${{encodeURIComponent(pluginId)}}/${{encodeURIComponent(token)}}/${{encodeURIComponent(name || 'file')}}`,
    resolveFile: async (file) => {{
      if (!file) return null;
      if (file.path) return bridge.registerPath(file.path);
      return {{
        status: 'success',
        name: file.name || 'local-file',
        size: file.size || 0,
        url: file,
        localObject: true
      }};
    }}
  }};
  window.PrimiGeniusWebAppBridge = bridge;
}})();
"#,
        pid_json = pid_json
    );
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", "application/javascript")
        .body(Body::from(js))
        .unwrap()
}

pub async fn plugin_webapp_bridge_register_files(
    State(state): State<Arc<AppState>>,
    AxumPath(plugin_id): AxumPath<String>,
    headers: HeaderMap,
    Json(data): Json<Value>,
) -> Response {
    let cfg = match get_webapp_bridge_cfg(&state, &plugin_id) {
        Ok(c) => c,
        Err((code, v)) => return (code, Json(v)).into_response(),
    };
    if !is_local_webapp_request(&headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "message": "Cross-origin bridge request denied" })),
        )
            .into_response();
    }

    let paths: Vec<String> = match data.get("paths") {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(ToString::to_string)
            .collect(),
        Some(Value::Null) | None => Vec::new(),
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "status": "error", "message": "paths must be a list" })),
            )
                .into_response();
        }
    };

    let max_files = cfg
        .get("webapp_bridge")
        .and_then(|b| b.get("max_register_files"))
        .and_then(Value::as_u64)
        .unwrap_or(64) as usize;
    if paths.len() > max_files {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": format!("Too many files; max is {}", max_files) })),
        )
            .into_response();
    }

    let mut files = Vec::new();
    let mut errors = Vec::new();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);

    for raw_path in paths {
        let abs = resolve_real_path(Path::new(raw_path.trim()));
        if let Err(reason) = webapp_file_allowed(&state, &cfg, &abs) {
            errors.push(json!({ "path": raw_path, "message": reason }));
            continue;
        }
        let token = Uuid::new_v4().simple().to_string();
        let name = abs
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("file")
            .to_string();
        let meta = match std::fs::metadata(&abs) {
            Ok(m) => m,
            Err(e) => {
                errors.push(json!({ "path": raw_path, "message": e.to_string() }));
                continue;
            }
        };
        let size = meta.len();
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0);
        let mime = webapp_file_mime(&abs);
        let abs_str = abs.to_string_lossy().into_owned();
        let entry = json!({
            "plugin_id": plugin_id,
            "path": abs_str,
            "name": name,
            "size": size,
            "mtime": mtime,
            "mime": mime,
            "created": now,
        });
        let _ = state.webapp_file_tokens.set(&token, entry);
        let url = format!(
            "/plugin-webapp-data/{}/{}/{}",
            percent_encode(&plugin_id),
            token,
            percent_encode(&name)
        );
        files.push(json!({
            "status": "success",
            "token": token,
            "name": name,
            "path": slash_path(&abs),
            "size": size,
            "mtime": mtime,
            "mime": mime,
            "url": url,
            "range": true,
        }));
    }

    Json(json!({ "status": "success", "files": files, "errors": errors })).into_response()
}

pub async fn plugin_webapp_bridge_run_task(
    State(state): State<Arc<AppState>>,
    AxumPath((plugin_id, task_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    let cfg = match get_webapp_bridge_cfg(&state, &plugin_id) {
        Ok(c) => c,
        Err((code, v)) => return (code, Json(v)).into_response(),
    };
    if !is_local_webapp_request(&headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "message": "Cross-origin bridge request denied" })),
        )
            .into_response();
    }

    let Some(task) = cfg
        .get("webapp_bridge")
        .and_then(|b| b.get("tasks"))
        .and_then(|t| t.get(&task_id))
        .filter(|v| v.is_object())
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "WebApp task is not configured for this plugin" })),
        )
            .into_response();
    };
    let script = task.get("script").and_then(Value::as_str).unwrap_or("").trim();
    if script.is_empty() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "WebApp task script is not configured" })),
        )
            .into_response();
    }
    let plugin_dir = resolve_real_path(Path::new(
        cfg.get("plugin_dir").and_then(Value::as_str).unwrap_or(""),
    ));
    let script_path = resolve_real_path(&plugin_dir.join(script));
    if !is_subpath(&script_path, &plugin_dir, false) || !script_path.is_file() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "WebApp task script was not found in the plugin directory" })),
        )
            .into_response();
    }
    if task.get("runner").and_then(Value::as_str).unwrap_or("python") != "python" {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": "Unsupported webapp task runner" })),
        )
            .into_response();
    }
    if !payload.is_object() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": "Task payload must be a JSON object" })),
        )
            .into_response();
    }

    let optional_fields: Vec<String> = task
        .get("optional_output_path_fields")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
        .unwrap_or_default();
    if let Some(fields) = task.get("path_fields").and_then(Value::as_array) {
        for f in fields.iter().filter_map(Value::as_str) {
            let Some(val) = payload.get(f) else {
                continue;
            };
            if val.is_null() {
                continue;
            }
            let s = val.as_str().unwrap_or("");
            if s.is_empty() {
                continue;
            }
            let p = resolve_real_path(Path::new(s));
            if !optional_fields.iter().any(|x| x == f) {
                if let Err(reason) = webapp_file_allowed(&state, &cfg, &p) {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "status": "error", "message": format!("{}: {}", f, reason) })),
                    )
                        .into_response();
                }
            } else if !webapp_file_extension_allowed(&cfg, &p) {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "status": "error",
                        "message": format!("{}: File extension is not allowed for this webapp bridge", f)
                    })),
                )
                    .into_response();
            }
        }
    }

    let Some(python_exe) = find_python_executable() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "status": "error", "message": "Python executable was not found for webapp task" })),
        )
            .into_response();
    };

    let allowed_roots: Vec<String> = webapp_allowed_roots(&state, &cfg)
        .iter()
        .map(|p| slash_path(p))
        .collect();
    let task_input = json!({
        "payload": payload,
        "context": {
            "pluginId": plugin_id,
            "pluginDir": slash_path(&plugin_dir),
            "outputsDir": slash_path(&state.paths.user_docs),
            "appInstallDir": slash_path(&state.paths.app_install_dir),
            "allowedRoots": allowed_roots,
            "fileExtensions": cfg.get("webapp_bridge").and_then(|b| b.get("file_extensions")).cloned().unwrap_or_else(|| json!([])),
        }
    });
    let timeout_secs = task
        .get("timeout_seconds")
        .and_then(Value::as_u64)
        .unwrap_or(300)
        .clamp(1, 3600);

    let mut cmd = tokio::process::Command::new(python_exe);
    cmd.arg(&script_path)
        .current_dir(&plugin_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "status": "error", "message": format!("WebApp task failed to start: {}", e) })),
            )
                .into_response();
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        let bytes = task_input.to_string().into_bytes();
        let _ = stdin.write_all(&bytes).await;
    }
    let out = match tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait_with_output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "status": "error", "message": format!("WebApp task failed: {}", e) })),
            )
                .into_response();
        }
        Err(_) => {
            return (
                StatusCode::GATEWAY_TIMEOUT,
                Json(json!({ "status": "error", "message": format!("WebApp task timed out after {}s", timeout_secs) })),
            )
                .into_response();
        }
    };

    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let code = out.status.code().unwrap_or(-1);
    if !out.status.success() {
        let msg = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("WebApp task exited with code {}", code)
        };
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "status": "error", "message": msg, "exitCode": code })),
        )
            .into_response();
    }

    let Ok(mut result) = serde_json::from_str::<Value>(if stdout.is_empty() { "{}" } else { &stdout }) else {
        let preview: String = stdout.chars().take(2000).collect();
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "status": "error", "message": "WebApp task did not return JSON", "stdout": preview })),
        )
            .into_response();
    };
    let Some(obj) = result.as_object_mut() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "status": "error", "message": "WebApp task returned a non-object JSON value" })),
        )
            .into_response();
    };
    obj.entry("status").or_insert_with(|| Value::String("success".into()));
    Json(result).into_response()
}

pub async fn plugin_webapp_bridge_file(
    State(state): State<Arc<AppState>>,
    AxumPath((plugin_id, token, _filename)): AxumPath<(String, String, String)>,
    req: Request<Body>,
) -> Response {
    let is_head = *req.method() == Method::HEAD;
    let headers = req.headers();
    let cfg = match get_webapp_bridge_cfg(&state, &plugin_id) {
        Ok(c) => c,
        Err((code, v)) => return (code, Json(v)).into_response(),
    };
    if !is_local_webapp_request(headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "message": "Cross-origin bridge request denied" })),
        )
            .into_response();
    }

    let Some(entry) = state.webapp_file_tokens.get(&token) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "File token not found" })),
        )
            .into_response();
    };
    if entry.get("plugin_id").and_then(Value::as_str) != Some(plugin_id.as_str()) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "File token not found" })),
        )
            .into_response();
    }
    let path_str = entry.get("path").and_then(Value::as_str).unwrap_or("");
    let path = PathBuf::from(path_str);
    if let Err(reason) = webapp_file_allowed(&state, &cfg, &path) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "message": reason })),
        )
            .into_response();
    }

    let Ok(meta) = std::fs::metadata(&path) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "File not found" })),
        )
            .into_response();
    };
    let size = meta.len();
    let mime = entry
        .get("mime")
        .and_then(Value::as_str)
        .unwrap_or_else(|| webapp_file_mime(&path))
        .to_string();
    let bname = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let disp = format!("inline; filename*=UTF-8''{}", percent_encode(bname));

    let range_hdr = headers
        .get("range")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_string();

    if range_hdr.is_empty() {
        let resp = Response::builder()
            .status(StatusCode::OK)
            .header("Accept-Ranges", "bytes")
            .header("Cache-Control", "no-cache")
            .header("Content-Disposition", disp)
            .header("Content-Type", mime)
            .header("Content-Length", size.to_string());
        if is_head {
            return resp.body(Body::empty()).unwrap();
        }
        let Ok(file) = tokio::fs::File::open(&path).await else {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        };
        let stream = unfold(Some(file), |opt| async move {
            let mut f = opt?;
            let mut buf = vec![0u8; 1024 * 1024];
            match f.read(&mut buf).await {
                Ok(0) => None,
                Ok(n) => {
                    buf.truncate(n);
                    Some((Ok::<_, std::io::Error>(bytes::Bytes::from(buf)), Some(f)))
                }
                Err(e) => Some((Err(e), None)),
            }
        });
        return resp.body(Body::from_stream(stream)).unwrap();
    }

    let parsed = range_hdr.strip_prefix("bytes=").and_then(|rest| {
        let (s_part, e_part) = rest.split_once('-')?;
        if s_part.is_empty() && e_part.is_empty() {
            return None;
        }
        if s_part.is_empty() {
            let suffix = e_part.parse::<u64>().ok()?;
            if suffix == 0 || size == 0 {
                return None;
            }
            let start = size.saturating_sub(suffix);
            Some((start, size - 1))
        } else {
            let start = s_part.parse::<u64>().ok()?;
            let end = if e_part.is_empty() {
                size.saturating_sub(1)
            } else {
                e_part.parse::<u64>().ok()?.min(size.saturating_sub(1))
            };
            if start >= size || end < start {
                return None;
            }
            Some((start, end))
        }
    });

    let Some((start, end)) = parsed else {
        return Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header("Content-Range", format!("bytes */{}", size))
            .header("Accept-Ranges", "bytes")
            .body(Body::empty())
            .unwrap();
    };
    let length = end - start + 1;

    let builder = Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "no-cache")
        .header("Content-Disposition", disp)
        .header("Content-Type", mime)
        .header("Content-Range", format!("bytes {}-{}/{}", start, end, size))
        .header("Content-Length", length.to_string());

    if is_head {
        return builder.body(Body::empty()).unwrap();
    }
    let Ok(mut file) = tokio::fs::File::open(&path).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    if file.seek(SeekFrom::Start(start)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let stream = unfold((Some(file), length), |(opt, rem)| async move {
        if rem == 0 {
            return None;
        }
        let mut f = opt?;
        let to_read = (rem as usize).min(1024 * 1024);
        let mut buf = vec![0u8; to_read];
        match f.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                let next_rem = rem - n as u64;
                Some((Ok::<_, std::io::Error>(bytes::Bytes::from(buf)), (Some(f), next_rem)))
            }
            Err(e) => Some((Err(e), (None, 0))),
        }
    });
    builder.body(Body::from_stream(stream)).unwrap()
}
