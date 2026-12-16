use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Local;
use flate2::read::GzDecoder;
use futures_util::StreamExt;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::cli_binder::{
    escape_for_quote_context, posix_shlex_quote, render_command_parameters,
};
use crate::config::{resolve_real_path, AppState};
use crate::java_runtime::resolve_windows_gui_home;
use crate::npipe_docker::{demux_docker_stream, DockerStreamDemuxer, OwnedEngineClient};
use crate::offline_r::{install_pinned_r_image_archive, R_CUSTOM_IMAGE};
use crate::output_postprocess::{snapshot_output_dir, strip_mount_paths_in_outputs};
use crate::plugin_registry::{
    extract_sample_name, find_binary_path, format_duration, get_plugin_name,
};
use crate::podman_manager::{run_hidden_command, DEFAULT_DOCKERHUB_MIRRORS};
use crate::routes_podman::{
    effective_network_mode, load_custom_mirrors, parse_image_ref, R_DOCKER_IMAGE,
};
use crate::runtime_logs::{LogCursor, LogCursorSession};
use crate::wsl_io_accel::{apply_scratch_env, CONTAINER_SCRATCH_DIR};

fn unix_now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub fn display_name(name: &Value) -> String {
    match name {
        Value::String(s) => s.clone(),
        Value::Object(map) => map
            .get("en")
            .and_then(Value::as_str)
            .or_else(|| map.get("zh").and_then(Value::as_str))
            .or_else(|| map.values().find_map(Value::as_str))
            .map(ToString::to_string)
            .unwrap_or_default(),
        other => other.to_string(),
    }
}

pub fn with_out_dir(mut payload: Value, out_dir: Option<&Path>) -> Value {
    if let Some(od) = out_dir {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("outDir".into(), Value::String(od.to_string_lossy().into_owned()));
        }
    }
    payload
}

pub fn plan_analysis_output(
    state: &AppState,
    plugin_id: Option<&str>,
    requested_dir: Option<&str>,
    category: &str,
    workflow: bool,
    reuse_existing_dir: bool,
) -> (PathBuf, bool) {
    let req = requested_dir.unwrap_or("").trim();
    let root = if req.is_empty() {
        state
            .paths
            .user_docs
            .join(if workflow { "workflow_output" } else { category })
    } else {
        resolve_real_path(Path::new(req))
    };
    if reuse_existing_dir && !req.is_empty() {
        return (root, true);
    }
    if workflow || category == "r_outputs" || req.is_empty() {
        let raw_pid = plugin_id.unwrap_or("output");
        let safe_name: String = raw_pid
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let ts = Local::now().format("%Y%m%d_%H%M%S_%3f").to_string();
        let suffix = &Uuid::new_v4().simple().to_string()[..6];
        return (root.join(format!("{}_{}_{}", safe_name, ts, suffix)), false);
    }
    (root, true)
}

pub fn prepare_analysis_output(state: &AppState, root: &Path, exist_ok: bool) -> Result<PathBuf, String> {
    if !exist_ok && root.exists() {
        // Still allow if directory didn't exist at plan time or match os.makedirs(exist_ok=exist_ok)
        if root.is_file() {
            return Err(format!("Output path is a file: {}", root.display()));
        }
    }
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    state.register_authorized_output_root(root);
    state.sys_log(None, "Linux", &format!("[SYSTEM] Output directory: {}", root.display()));
    Ok(root.to_path_buf())
}

// ---- showWhen evaluation ----

fn build_show_when_param_map(param_defs: &[Value]) -> HashMap<String, Value> {
    let mut map = HashMap::new();
    for item in param_defs {
        if let Some(pid) = item.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            map.insert(pid.to_string(), item.clone());
        }
    }
    map
}

fn normalize_show_when_scalar(val: Option<&Value>) -> String {
    match val {
        None | Some(Value::Null) => String::new(),
        Some(Value::Bool(b)) => if *b { "true".into() } else { "false".into() },
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| {
                if v.is_null() {
                    return None;
                }
                let s = normalize_show_when_scalar(Some(v));
                (!s.is_empty()).then_some(s)
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn is_show_when_empty(val: Option<&Value>) -> bool {
    match val {
        None | Some(Value::Null) => true,
        Some(Value::Bool(_)) => false,
        Some(Value::String(s)) => s.is_empty(),
        Some(Value::Array(a)) => a.is_empty() || a.iter().all(|v| is_show_when_empty(Some(v))),
        Some(Value::Object(m)) => m.is_empty(),
        Some(_) => false,
    }
}

pub fn is_show_when_checked(raw_val: Option<&Value>, param_def: Option<&Value>) -> bool {
    let Some(val) = raw_val else {
        return false;
    };
    if val.is_null() {
        return false;
    }
    if let Some(b) = val.as_bool() {
        return b;
    }
    if let Some(arr) = val.as_array() {
        return !arr.is_empty();
    }
    let text = match val {
        Value::String(s) => s.trim().to_string(),
        other => other.to_string().trim().to_string(),
    };
    let is_checkbox = param_def
        .and_then(|d| d.get("type"))
        .and_then(Value::as_str)
        .map(|s| s.eq_ignore_ascii_case("checkbox"))
        .unwrap_or(false);
    if is_checkbox {
        if let Some(def) = param_def {
            if let Some(tv) = def.get("true_value").filter(|v| !v.is_null()) {
                let tvs = normalize_show_when_scalar(Some(tv));
                if !tvs.trim().is_empty() && text == tvs.trim() {
                    return true;
                }
            }
            if let Some(vt) = def.get("value").filter(|v| !v.is_null()) {
                let vts = normalize_show_when_scalar(Some(vt));
                if !vts.trim().is_empty() && text == vts.trim() {
                    return true;
                }
            }
            if let Some(fv) = def.get("false_value").filter(|v| !v.is_null()) {
                let fvs = normalize_show_when_scalar(Some(fv));
                if text == fvs.trim() {
                    return false;
                }
            }
        }
    }
    let lowered = text.to_ascii_lowercase();
    if matches!(lowered.as_str(), "true" | "1" | "on" | "yes") {
        return true;
    }
    if matches!(lowered.as_str(), "false" | "0" | "none" | "off" | "no" | "") {
        return false;
    }
    is_checkbox && !text.is_empty()
}

fn to_finite_float(val: Option<&Value>) -> Option<f64> {
    let v = val?;
    if v.is_null() || v.is_boolean() {
        return None;
    }
    if let Some(f) = v.as_f64() {
        return f.is_finite().then_some(f);
    }
    if let Some(s) = v.as_str() {
        let t = s.trim();
        if t.is_empty() {
            return None;
        }
        if let Ok(f) = t.parse::<f64>() {
            return f.is_finite().then_some(f);
        }
    }
    None
}

fn eval_show_when_rec(
    show_when: &Value,
    params: &Map<String, Value>,
    param_map: &HashMap<String, Value>,
    visiting: &mut HashSet<String>,
) -> bool {
    if show_when.is_null() {
        return true;
    }
    if let Some(arr) = show_when.as_array() {
        return arr
            .iter()
            .all(|c| eval_show_when_rec(c, params, param_map, visiting));
    }
    let Some(obj) = show_when.as_object() else {
        return true;
    };
    if let Some(any_list) = obj.get("any").and_then(Value::as_array) {
        return any_list
            .iter()
            .any(|c| eval_show_when_rec(c, params, param_map, visiting));
    }
    if let Some(all_list) = obj.get("all").and_then(Value::as_array) {
        return all_list
            .iter()
            .all(|c| eval_show_when_rec(c, params, param_map, visiting));
    }
    let pid = obj.get("param").and_then(Value::as_str).unwrap_or("");
    if pid.is_empty() {
        return true;
    }
    let op = obj.get("op").and_then(Value::as_str).unwrap_or("eq");
    let expected = obj.get("value");
    let ref_def = param_map.get(pid);

    let owned_default: Option<Value>;
    let raw_actual: Option<&Value> = if let Some(v) = params.get(pid) {
        Some(v)
    } else if let Some(rdef) = ref_def {
        if let Some(dflt) = rdef.get("default") {
            if !visiting.contains(pid) {
                if let Some(ref_sw) = rdef.get("showWhen").filter(|v| !v.is_null()) {
                    visiting.insert(pid.to_string());
                    let vis = eval_show_when_rec(ref_sw, params, param_map, visiting);
                    visiting.remove(pid);
                    owned_default = if vis { Some(dflt.clone()) } else { None };
                    owned_default.as_ref()
                } else {
                    Some(dflt)
                }
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    let actual = normalize_show_when_scalar(raw_actual);
    let expected_norm = normalize_show_when_scalar(expected);
    let is_ref_checkbox = ref_def
        .and_then(|d| d.get("type"))
        .and_then(Value::as_str)
        .map(|s| s.eq_ignore_ascii_case("checkbox"))
        .unwrap_or(false);

    match op {
        "eq" => {
            if is_ref_checkbox && matches!(expected_norm.to_ascii_lowercase().as_str(), "true" | "false") {
                is_show_when_checked(raw_actual, ref_def) == expected_norm.eq_ignore_ascii_case("true")
            } else {
                actual == expected_norm
            }
        }
        "neq" | "ne" => {
            if is_ref_checkbox && matches!(expected_norm.to_ascii_lowercase().as_str(), "true" | "false") {
                is_show_when_checked(raw_actual, ref_def) != expected_norm.eq_ignore_ascii_case("true")
            } else {
                actual != expected_norm
            }
        }
        "in" => expected
            .and_then(Value::as_array)
            .map(|arr| arr.iter().any(|v| normalize_show_when_scalar(Some(v)) == actual))
            .unwrap_or(false),
        "notIn" => expected
            .and_then(Value::as_array)
            .map(|arr| arr.iter().all(|v| normalize_show_when_scalar(Some(v)) != actual))
            .unwrap_or(false),
        "gt" | "lt" | "gte" | "lte" => {
            let Some(a_num) = to_finite_float(raw_actual) else {
                return false;
            };
            let Some(e_num) = to_finite_float(expected) else {
                return false;
            };
            match op {
                "gt" => a_num > e_num,
                "lt" => a_num < e_num,
                "gte" => a_num >= e_num,
                "lte" => a_num <= e_num,
                _ => true,
            }
        }
        "contains" => {
            if let Some(arr) = raw_actual.and_then(Value::as_array) {
                arr.iter()
                    .any(|v| normalize_show_when_scalar(Some(v)) == expected_norm)
                    || actual.contains(&expected_norm)
            } else {
                actual.contains(&expected_norm)
            }
        }
        "checked" => is_show_when_checked(raw_actual, ref_def),
        "unchecked" => !is_show_when_checked(raw_actual, ref_def),
        "notEmpty" => !is_show_when_empty(raw_actual),
        "empty" => is_show_when_empty(raw_actual),
        _ => true,
    }
}

pub fn evaluate_show_when(
    show_when: Option<&Value>,
    params: &Map<String, Value>,
    param_defs: &[Value],
) -> bool {
    let Some(sw) = show_when else {
        return true;
    };
    if sw.is_null() {
        return true;
    }
    let param_map = build_show_when_param_map(param_defs);
    let mut visiting = HashSet::new();
    eval_show_when_rec(sw, params, &param_map, &mut visiting)
}

// ---- Command construction helpers ----

fn detect_execution_type(cfg: &Value) -> String {
    if let Some(explicit) = cfg.get("execution_type").and_then(Value::as_str) {
        let t = explicit.trim().to_ascii_lowercase();
        if !t.is_empty() {
            return t;
        }
    }
    let bname = cfg.get("binary_name").and_then(Value::as_str).unwrap_or("");
    if let Some(ext) = Path::new(bname).extension().and_then(|s| s.to_str()) {
        match ext.to_ascii_lowercase().as_str() {
            "jar" => return "java".into(),
            "py" => return "python".into(),
            "pl" => return "perl".into(),
            "sh" => return "shell".into(),
            "r" => return "rscript".into(),
            "rb" => return "ruby".into(),
            "lua" => return "lua".into(),
            "js" => return "node".into(),
            _ => {}
        }
    }
    "binary".into()
}

fn build_version_command(cfg: &Value) -> String {
    let custom = cfg
        .get("version_command")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !custom.is_empty() {
        return custom.to_string();
    }
    let exec_type = detect_execution_type(cfg);
    let bin_name = cfg.get("binary_name").and_then(Value::as_str).unwrap_or("");
    let bin_sub = cfg.get("binary_subdir").and_then(Value::as_str).unwrap_or("");
    if bin_name.is_empty() {
        return String::new();
    }
    let is_local = cfg
        .get("local_binary")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let tool_path = if bin_sub.is_empty() {
        format!("/tool_root/{}", bin_name)
    } else {
        format!("/tool_root/{}/{}", bin_sub, bin_name)
    };
    let tool_dir = if bin_sub.is_empty() {
        "/tool_root".to_string()
    } else {
        format!("/tool_root/{}", bin_sub)
    };
    let tool_ref = if is_local { tool_path.as_str() } else { bin_name };

    match exec_type.as_str() {
        "java" => format!("java -jar {} --version 2>&1 || java -version 2>&1 | head -1", tool_ref),
        "python" => format!("python3 {} --version 2>&1 || python3 --version 2>&1", tool_ref),
        "perl" => format!("perl {} --version 2>&1 || perl -v 2>&1 | head -2", tool_ref),
        "shell" => {
            let mut sh_bin = cfg
                .get("shell")
                .and_then(Value::as_str)
                .unwrap_or("bash")
                .trim()
                .to_ascii_lowercase();
            if sh_bin != "bash" && sh_bin != "sh" {
                sh_bin = "bash".into();
            }
            format!("{} {} --version 2>&1 || {} --version 2>&1 | head -1", sh_bin, tool_ref, sh_bin)
        }
        "rscript" => format!("Rscript {} --version 2>&1 || Rscript --version 2>&1", tool_ref),
        "node" => format!("node {} --version 2>&1 || node --version 2>&1", tool_ref),
        _ => {
            let flags = ["--version", "-version", "-v", "-V", "--help"];
            if is_local {
                flags
                    .iter()
                    .map(|a| format!("(cd {} && ./{} {} 2>&1)", tool_dir, bin_name, a))
                    .collect::<Vec<_>>()
                    .join(" || ")
            } else {
                flags
                    .iter()
                    .map(|a| format!("{} {} 2>&1", tool_ref, a))
                    .collect::<Vec<_>>()
                    .join(" || ")
            }
        }
    }
}

fn fallback_tool_version(cfg: &Value) -> String {
    let explicit = cfg
        .get("tool_version")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !explicit.is_empty() {
        return explicit.to_string();
    }
    let img = cfg.get("docker_image").and_then(Value::as_str).unwrap_or("");
    let (_, tag, _) = parse_image_ref(img);
    if let Some(t) = tag.filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("latest")) {
        return t;
    }
    let bn = cfg
        .get("binary_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !bn.is_empty() {
        return if cfg.get("local_binary").and_then(Value::as_bool).unwrap_or(false) {
            format!("{} (local binary)", bn)
        } else {
            format!("{} (container binary)", bn)
        };
    }
    "Unavailable".to_string()
}

fn parse_tool_version_output(output_text: &str, cfg: &Value) -> String {
    if output_text.is_empty() {
        return String::new();
    }
    let mut lines = Vec::new();
    let mut seen = HashSet::new();
    for raw in output_text.lines() {
        let l = raw.trim();
        if l.is_empty() || !seen.insert(l.to_string()) {
            continue;
        }
        lines.push(l.to_string());
    }
    if lines.is_empty() {
        return String::new();
    }
    let bin_name = cfg
        .get("binary_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let version_hint =
        Regex::new(r"(?i)(version|v\.?\s*\d|release|kent source version|build\s*\d|\d+\.\d+)")
            .unwrap();
    let noisy_hint =
        Regex::new(r"(?i)(usage:|copyright|license|error:|not found|permission denied|unknown)")
            .unwrap();

    for l in &lines {
        if noisy_hint.is_match(l) && !version_hint.is_match(l) {
            continue;
        }
        if version_hint.is_match(l) {
            return l.chars().take(200).collect();
        }
        if !bin_name.is_empty()
            && l.to_ascii_lowercase().contains(&bin_name)
            && !l.to_ascii_lowercase().contains("usage:")
        {
            return l.chars().take(200).collect();
        }
    }
    for l in &lines {
        if noisy_hint.is_match(l) {
            continue;
        }
        return l.chars().take(200).collect();
    }
    String::new()
}

pub fn clean_command(cmd: &str) -> String {
    let protected = cmd.replace(";;", "\x00DOUBLE_SEMI\x00");
    let re_spaces = Regex::new(r"  +").unwrap();
    let collapsed = re_spaces.replace_all(&protected, " ");
    let re_ops = Regex::new(r"\s*(&&|\|\||;)\s*").unwrap();
    let ops_cleaned = re_ops.replace_all(&collapsed, " $1 ");
    ops_cleaned
        .replace("\x00DOUBLE_SEMI\x00", ";;")
        .trim()
        .to_string()
}

pub fn render_linux_path_arguments(
    command: &str,
    arguments: &HashMap<String, Vec<String>>,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut quote: Option<char> = None;
    let mut substitutions: Vec<Option<char>> = Vec::new();
    let bytes = command.as_bytes();
    let len = bytes.len();
    let mut start = 0usize;
    let mut i = 0usize;

    while i < len {
        let b = bytes[i];
        if b == b'\\' && quote != Some('\'') {
            i = (i + 2).min(len);
            continue;
        }
        if b == b'{' {
            if let Some(rel_end) = command[i + 1..].find('}') {
                let end = i + 1 + rel_end;
                let token = &command[i..=end];
                if let Some(paths) = arguments.get(token) {
                    let joined = paths.join(" ");
                    let val = match quote {
                        Some('\'') => escape_for_quote_context(&joined, Some('\''), false),
                        Some('"') => escape_for_quote_context(&joined, Some('"'), false),
                        _ => paths
                            .iter()
                            .map(|p| posix_shlex_quote(p))
                            .collect::<Vec<_>>()
                            .join(" "),
                    };
                    parts.push(command[start..i].to_string());
                    parts.push(val);
                    start = end + 1;
                    i = end + 1;
                    continue;
                }
            }
        }
        let ch = b as char;
        if Some(ch) == quote {
            quote = None;
        } else if quote.is_none() && (b == b'\'' || b == b'"') {
            quote = Some(ch);
        } else if quote != Some('\'') && command[i..].starts_with("$(") {
            substitutions.push(quote);
            quote = None;
            i += 2;
            continue;
        } else if quote.is_none() && !substitutions.is_empty() {
            if b == b'(' {
                substitutions.push(None);
            } else if b == b')' {
                quote = substitutions.pop().unwrap_or(None);
            }
        }
        let w = command[i..]
            .chars()
            .next()
            .map(|c| c.len_utf8())
            .unwrap_or(1);
        i += w;
    }
    parts.push(command[start..].to_string());
    parts.concat()
}

fn format_param_value(param: &Value, value: &Value) -> String {
    if value.is_null() || value.as_str() == Some("") {
        return "未设置".into();
    }
    let ptype = param
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if ptype == "file" {
        let short = |v: &Value| -> String {
            let s = v.as_str().map(ToString::to_string).unwrap_or_else(|| v.to_string());
            Path::new(&s)
                .file_name()
                .and_then(|n| n.to_str())
                .map(ToString::to_string)
                .unwrap_or(s)
        };
        if let Some(arr) = value.as_array() {
            let mut flat = Vec::new();
            for item in arr {
                if let Some(sub) = item.as_array() {
                    for x in sub {
                        if !x.is_null() && x.as_str() != Some("") {
                            flat.push(short(x));
                        }
                    }
                } else if !item.is_null() && item.as_str() != Some("") {
                    flat.push(short(item));
                }
            }
            return if flat.is_empty() {
                "未设置".into()
            } else {
                flat.join(", ")
            };
        }
        return short(value);
    }
    if ptype == "checkbox" {
        let enabled = is_show_when_checked(Some(value), Some(param));
        if enabled {
            let token = param
                .get("true_value")
                .or_else(|| param.get("value"))
                .filter(|v| !v.is_null() && v.as_bool() != Some(true) && v.as_str() != Some(""));
            if let Some(t) = token {
                return format!("已启用 ({})", normalize_show_when_scalar(Some(t)));
            }
            return "已启用".into();
        }
        return "未启用".into();
    }
    if ptype == "select" {
        let v_str = normalize_show_when_scalar(Some(value));
        if let Some(opts) = param.get("options").and_then(Value::as_array) {
            for opt in opts {
                if let Some(obj) = opt.as_object() {
                    let ov = normalize_show_when_scalar(obj.get("value"));
                    if ov == v_str {
                        return obj
                            .get("label")
                            .or_else(|| obj.get("value"))
                            .map(display_name)
                            .unwrap_or(v_str);
                    }
                } else if normalize_show_when_scalar(Some(opt)) == v_str {
                    return v_str;
                }
            }
        }
        return v_str;
    }
    if let Some(arr) = value.as_array() {
        let items: Vec<String> = arr
            .iter()
            .filter(|v| !v.is_null() && v.as_str() != Some(""))
            .map(|v| normalize_show_when_scalar(Some(v)))
            .collect();
        return if items.is_empty() {
            "未设置".into()
        } else {
            items.join(", ")
        };
    }
    normalize_show_when_scalar(Some(value))
}

fn build_parameter_log_lines(cfg: &Value, params: &Map<String, Value>) -> Vec<String> {
    let mut lines = Vec::new();
    let mut seen = HashSet::new();
    if let Some(defs) = cfg.get("parameters").and_then(Value::as_array) {
        for param in defs {
            let Some(pid) = param.get("id").and_then(Value::as_str).filter(|s| !s.is_empty())
            else {
                continue;
            };
            let ptype = param.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(ptype, "group_header" | "button") || !seen.insert(pid.to_string()) {
                continue;
            }
            if let Some(val) = params.get(pid) {
                let label = param
                    .get("label")
                    .map(display_name)
                    .unwrap_or_else(|| pid.to_string());
                let formatted = format_param_value(param, val);
                lines.push(format!("  - {}: {}", label, formatted));
            }
        }
    }
    lines
}

fn split_non_posix_args(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut has_token = false;
    for ch in s.chars() {
        match quote {
            Some(q) => {
                if ch == q {
                    quote = None;
                } else {
                    cur.push(ch);
                }
            }
            None => {
                if ch == '"' || ch == '\'' {
                    quote = Some(ch);
                    has_token = true;
                } else if ch.is_whitespace() {
                    if has_token {
                        out.push(std::mem::take(&mut cur));
                        has_token = false;
                    }
                } else {
                    cur.push(ch);
                    has_token = true;
                }
            }
        }
    }
    if has_token {
        out.push(cur);
    }
    out
}

pub fn terminate_native_pid(pid: u32) {
    if cfg!(windows) {
        let pid_s = pid.to_string();
        let _ = run_hidden_command("taskkill", &["/PID", &pid_s, "/T", "/F"], Duration::from_secs(10));
    }
}

// ---- Image pull & auto-build helpers ----

pub async fn try_build_plugin_image(
    state: &AppState,
    client: &OwnedEngineClient,
    cfg: &Value,
    image_ref: &str,
) -> bool {
    let plugin_dir_str = cfg.get("plugin_dir").and_then(Value::as_str).unwrap_or("").trim();
    if plugin_dir_str.is_empty() {
        return false;
    }
    let plugin_dir = Path::new(plugin_dir_str);
    let dockerfile = plugin_dir.join("Dockerfile");
    if !dockerfile.is_file() {
        return false;
    }
    let plugin_id = cfg
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("unknown_plugin");
    state.sys_log(
        None,
        "Linux",
        &format!("[SYSTEM] Auto-build image for plugin {}: {}", plugin_id, image_ref),
    );
    state.sys_log(None, "Linux", &format!("[SYSTEM] Build context: {}", plugin_dir_str));

    let pdir_c = plugin_dir.to_path_buf();
    let tar_bytes = match tokio::task::spawn_blocking(move || {
        let mut buf = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut buf);
            builder.append_dir_all(".", &pdir_c).map_err(|e| e.to_string())?;
            builder.finish().map_err(|e| e.to_string())?;
        }
        Ok::<Vec<u8>, String>(buf)
    })
    .await
    {
        Ok(Ok(b)) => b,
        _ => return false,
    };

    match client
        .build_image_tar(tar_bytes, "Dockerfile", image_ref, Duration::from_secs(1800))
        .await
    {
        Ok(lines) => {
            for l in lines {
                state.sys_log(None, "Linux", &format!("[BUILD] {}", l));
            }
            if client
                .inspect_image(image_ref, Duration::from_secs(15))
                .await
                .ok()
                .flatten()
                .is_some()
            {
                state.image_exists_cache.write().unwrap().insert(image_ref.to_string());
                state.sys_log(None, "Linux", &format!("[SYSTEM] Auto-build success: {}", image_ref));
                return true;
            }
            false
        }
        Err(e) => {
            state.sys_log(None, "Linux", &format!("[WARN] Auto-build image failed ({}): {}", image_ref, e));
            false
        }
    }
}

pub async fn pull_image_with_fallback(
    state: &Arc<AppState>,
    image_name: &str,
    run_id: Option<&str>,
    channel: &str,
) -> Result<(), String> {
    let _pull_guard = state.image_pull_lock.lock().await;
    state.pull_in_progress.store(true, Ordering::SeqCst);

    let res: Result<(), String> = async {
        if !state.podman_manager.is_engine_ready().await {
            return Err("Runtime engine is not ready".to_string());
        }
        let client = state.podman_manager.engine_client();
        let mut candidates = vec![image_name.to_string()];
        let (name_part, tag_part, dig_part) = parse_image_ref(image_name);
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
            let mut mirrors = load_custom_mirrors(state);
            if mirrors.is_empty() {
                mirrors = state.podman_manager.get_configured_mirrors(true);
            }
            if mirrors.is_empty() {
                mirrors = DEFAULT_DOCKERHUB_MIRRORS
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect();
            }
            for m in mirrors {
                candidates.push(format!("{}/{}{}", m, repo_path, suffix));
            }
        }

        let mut errs = Vec::new();
        for (idx, cand) in candidates.iter().enumerate() {
            state.sys_log(
                run_id,
                channel,
                &format!("[SYSTEM] Pull source {}/{}: trying {}", idx + 1, candidates.len(), cand),
            );
            match client.pull_image_stream(cand, None).await {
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
                            let (orig_repo, orig_tag, _) = parse_image_ref(image_name);
                            let _ = client
                                .tag_image(cand, &orig_repo, orig_tag.as_deref().unwrap_or("latest"))
                                .await;
                        }
                        state
                            .image_exists_cache
                            .write()
                            .unwrap()
                            .insert(image_name.to_string());
                        *state.images_cache.lock().unwrap() = None;
                        state.sys_log(run_id, channel, &format!("[SYSTEM] Pull complete {}", image_name));
                        return Ok(());
                    }
                    if let Some(e) = cand_err {
                        errs.push(format!("{}: {}", cand, e));
                    }
                }
                Err(e) => errs.push(format!("{}: {}", cand, e)),
            }
        }

        if image_name == R_DOCKER_IMAGE {
            state.sys_log(
                run_id,
                channel,
                "[SYSTEM] Registry sources unavailable; trying the verified PrimiGenius R image archive...",
            );
            let mode = effective_network_mode(state);
            let journal = Arc::clone(&state.log_journal);
            let rid_owned = run_id.unwrap_or("__system__").to_string();
            let ch_owned = channel.to_string();
            let log_cb: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(move |msg| {
                journal.enqueue(&rid_owned, &ch_owned, &[msg.to_string()], false);
            });
            match install_pinned_r_image_archive(&state.podman_manager, mode, log_cb).await {
                Ok(()) => {
                    state
                        .image_exists_cache
                        .write()
                        .unwrap()
                        .insert(R_DOCKER_IMAGE.to_string());
                    *state.images_cache.lock().unwrap() = None;
                    return Ok(());
                }
                Err(e) => errs.push(format!("PrimiGenius release archive: {}", e)),
            }
        }

        Err(if errs.is_empty() {
            format!("No pull source available for {}", image_name)
        } else {
            errs.join("; ")
        })
    }
    .await;

    state.pull_in_progress.store(false, Ordering::SeqCst);
    res
}

// ---- Container log streaming + robust wait ----

pub async fn robust_container_wait(
    state: &AppState,
    client: &OwnedEngineClient,
    cid: &str,
    timeout: Option<Duration>,
) -> Result<i64, String> {
    let deadline = timeout.map(|d| Instant::now() + d);
    let mut failures = 0u32;
    loop {
        let remaining = deadline.map(|dl| dl.saturating_duration_since(Instant::now()));
        if matches!(remaining, Some(r) if r.is_zero()) {
            return Err("Container wait deadline exceeded; task was not restarted".to_string());
        }
        if let Ok(Some(insp)) = client.inspect_container(cid, Duration::from_secs(10)).await {
            if let Some(st) = insp.get("State") {
                let status = st.get("Status").and_then(Value::as_str).unwrap_or("");
                if matches!(status, "exited" | "dead" | "stopped") {
                    return Ok(st.get("ExitCode").and_then(Value::as_i64).unwrap_or(-1));
                }
            }
        }
        match client.wait_container(cid, remaining).await {
            Ok(code) => return Ok(code),
            Err(e) => {
                failures += 1;
                if failures >= 20 {
                    return Err(format!(
                        "Container state is unknown after connection loss; output and task were preserved ({})",
                        e
                    ));
                }
                let _ = state.podman_manager.start_wsl_podman_service(false).await;
                let sleep_ms = ((250 * failures).min(3000)) as u64;
                tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
            }
        }
    }
}

pub struct LogStreamStop {
    flag: std::sync::atomic::AtomicBool,
    notify: tokio::sync::Notify,
}

impl LogStreamStop {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            flag: std::sync::atomic::AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        })
    }

    pub fn trigger(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_stopped(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    pub async fn wait_stopped(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_stopped() {
                return;
            }
            notified.await;
        }
    }
}

pub fn spawn_container_log_stream_task<F>(
    state: Arc<AppState>,
    client: OwnedEngineClient,
    cid: String,
    stop: Arc<LogStreamStop>,
    cursor: Arc<Mutex<LogCursor>>,
    on_line: F,
) -> tokio::task::JoinHandle<()>
where
    F: FnMut(&str) + Send + 'static,
{
    tokio::spawn(async move {
        let mut on_line = on_line;
        let mut failures = 0u32;
        while !stop.is_stopped() {
            let since = cursor.lock().unwrap().since_unix();
            match client
                .container_logs_stream(&cid, true, None, since, true)
                .await
            {
                Ok(mut stream) => {
                    let mut sess = LogCursorSession::from_cursor(&cursor.lock().unwrap());
                    let mut demux = DockerStreamDemuxer::new();
                    let mut had_err = false;
                    while !stop.is_stopped() {
                        tokio::select! {
                            biased;
                            _ = stop.wait_stopped() => break,
                            next_item = stream.next() => match next_item {
                                Some(Ok(bytes)) => {
                                    for (_stype, payload) in demux.push(&bytes) {
                                        if let Err(e) = sess.push_chunk(&payload, &mut on_line) {
                                            let _ = e;
                                        }
                                    }
                                    failures = 0;
                                }
                                Some(Err(_)) => {
                                    had_err = true;
                                    break;
                                }
                                None => break,
                            }
                        }
                    }
                    for (_stype, payload) in demux.finish() {
                        let _ = sess.push_chunk(&payload, &mut on_line);
                    }
                    if let Ok(updated) = sess.finish(&mut on_line) {
                        *cursor.lock().unwrap() = updated;
                    }
                    if stop.is_stopped() {
                        return;
                    }
                    if !had_err {
                        if let Ok(Some(insp)) =
                            client.inspect_container(&cid, Duration::from_secs(5)).await
                        {
                            let st = insp
                                .get("State")
                                .and_then(|s| s.get("Status"))
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            if matches!(st, "exited" | "dead" | "stopped") {
                                return;
                            }
                        }
                    }
                }
                Err(e) => {
                    failures += 1;
                    if failures == 1 {
                        state.sys_log(
                            None,
                            "Linux",
                            &format!(
                                "[WARN] Log transport interrupted; resuming from timestamp cursor: {}",
                                e
                            ),
                        );
                    }
                    let _ = state.podman_manager.start_wsl_podman_service(false).await;
                }
            }
            let wait_ms = ((250 * failures.max(1)).min(3000)) as u64;
            tokio::time::sleep(Duration::from_millis(wait_ms)).await;
        }
    })
}

pub async fn collect_final_logs<F>(
    client: &OwnedEngineClient,
    cid: &str,
    cursor: &Arc<Mutex<LogCursor>>,
    mut on_line: F,
) where
    F: FnMut(&str),
{
    let since = cursor.lock().unwrap().since_unix();
    if let Ok(raw) = client.container_logs_once(cid, None, since, true).await {
        let mut sess = LogCursorSession::from_cursor(&cursor.lock().unwrap());
        for (_st, payload) in demux_docker_stream(&raw) {
            let _ = sess.push_chunk(&payload, &mut on_line);
        }
        if let Ok(updated) = sess.finish(&mut on_line) {
            *cursor.lock().unwrap() = updated;
        }
    }
}

pub fn schedule_container_cleanup(state: Arc<AppState>, container_id: String) {
    state.sys_log(
        None,
        "Linux",
        &format!(
            "[SYSTEM] Container {} auto-cleanup scheduled",
            &container_id[..container_id.len().min(12)]
        ),
    );
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        if !state.podman_manager.is_engine_ready().await {
            return;
        }
        let client = state.podman_manager.engine_client();
        let short = &container_id[..container_id.len().min(12)];
        for attempt in 0..5u32 {
            match client
                .inspect_container(&container_id, Duration::from_secs(10))
                .await
            {
                Ok(None) => {
                    state.sys_log(
                        None,
                        "Linux",
                        &format!("[SYSTEM] Container {} already removed", short),
                    );
                    return;
                }
                Ok(Some(insp)) => {
                    let st = insp
                        .get("State")
                        .and_then(|s| s.get("Status"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if st == "running" {
                        let _ = client.kill_container(&container_id).await;
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    }
                    match client.remove_container(&container_id, true).await {
                        Ok(()) => {
                            state.sys_log(
                                None,
                                "Linux",
                                &format!("[SYSTEM] Auto-cleaned container {}", short),
                            );
                            let _ = state.docker_events_tx.send(
                                json!({ "Type": "container", "Action": "destroy", "id": container_id })
                                    .to_string(),
                            );
                            return;
                        }
                        Err(e) => {
                            if attempt < 4 {
                                state.sys_log(
                                    None,
                                    "Linux",
                                    &format!(
                                        "[WARN] Container cleanup attempt {} failed for {}: {}, retrying...",
                                        attempt + 1,
                                        short,
                                        e
                                    ),
                                );
                                tokio::time::sleep(Duration::from_secs(3)).await;
                            } else {
                                state.sys_log(
                                    None,
                                    "Linux",
                                    &format!(
                                        "[WARN] Container cleanup failed after 5 attempts for {}: {}",
                                        short, e
                                    ),
                                );
                            }
                        }
                    }
                }
                Err(e) => {
                    if attempt < 4 {
                        state.sys_log(
                            None,
                            "Linux",
                            &format!(
                                "[WARN] Container cleanup attempt {} failed for {}: {}, retrying...",
                                attempt + 1,
                                short,
                                e
                            ),
                        );
                        tokio::time::sleep(Duration::from_secs(3)).await;
                    }
                }
            }
        }
    });
}

// ---- Plugin Binary Setup (Routes 1, 2, 3) ----

fn extract_tar_reader<R: Read>(mut reader: R, target: &Path, emit: &dyn Fn(usize, usize)) -> Result<(), String> {
    let mut archive = tar::Archive::new(&mut reader);
    let entries = archive.entries().map_err(|e| e.to_string())?;
    let mut count = 0usize;
    for entry_res in entries {
        let mut entry = entry_res.map_err(|e| e.to_string())?;
        let _ = entry.unpack_in(target).map_err(|e| e.to_string())?;
        count += 1;
        if count % 10 == 0 {
            emit(count.min(90), 100);
        }
    }
    emit(100, 100);
    Ok(())
}

fn is_gzip_magic(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let mut buf = [0u8; 2];
    f.read_exact(&mut buf).is_ok() && buf == [0x1f, 0x8b]
}

fn extract_plugin_payload_with_progress(
    src_path: &Path,
    target: &Path,
    progress_cb: Option<&dyn Fn(i64, &str)>,
) -> Result<(), String> {
    let lp = src_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let emit = |idx: usize, total: usize| {
        if let Some(cb) = progress_cb {
            let pct = if total == 0 {
                10
            } else {
                (10 + (60 * idx / total)).min(70).max(10) as i64
            };
            cb(pct, "Extracting package...");
        }
    };

    if lp.ends_with(".zip") {
        let f = File::open(src_path).map_err(|e| e.to_string())?;
        let mut z = zip::ZipArchive::new(f).map_err(|e| e.to_string())?;
        let total = z.len().max(1);
        for i in 0..z.len() {
            let mut entry = z.by_index(i).map_err(|e| e.to_string())?;
            let Some(rel) = entry.enclosed_name() else {
                continue;
            };
            let out = target.join(rel);
            if entry.is_dir() {
                fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            } else {
                if let Some(parent) = out.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let mut of = File::create(&out).map_err(|e| e.to_string())?;
                io::copy(&mut entry, &mut of).map_err(|e| e.to_string())?;
            }
            if i + 1 == total || (i + 1) % 10 == 0 {
                emit(i + 1, total);
            }
        }
    } else if lp.ends_with(".tar.gz") || lp.ends_with(".tgz") {
        let mut extracted = false;
        if let Ok(f) = File::open(src_path) {
            let dec = GzDecoder::new(BufReader::new(f));
            if extract_tar_reader(dec, target, &emit).is_ok() {
                extracted = true;
            }
        }
        if !extracted {
            // Double-gzip or multi-layer unwrap
            let tmp_tar = target.with_extension("decompressed.tar");
            if let Ok(f) = File::open(src_path) {
                if let Ok(mut out) = File::create(&tmp_tar) {
                    let mut dec = GzDecoder::new(BufReader::new(f));
                    if io::copy(&mut dec, &mut out).is_ok() {
                        drop(out);
                        let mut attempts = 0;
                        while attempts < 5 && is_gzip_magic(&tmp_tar) {
                            let tmp2 = target.with_extension("decompressed.tar.gz");
                            if let (Ok(in2), Ok(mut out2)) = (File::open(&tmp_tar), File::create(&tmp2)) {
                                let mut dec2 = GzDecoder::new(BufReader::new(in2));
                                if io::copy(&mut dec2, &mut out2).is_ok() {
                                    drop(out2);
                                    let _ = fs::rename(&tmp2, &tmp_tar);
                                    attempts += 1;
                                    continue;
                                }
                            }
                            let _ = fs::remove_file(&tmp2);
                            break;
                        }
                        if let Ok(tf) = File::open(&tmp_tar) {
                            if extract_tar_reader(tf, target, &emit).is_ok() {
                                extracted = true;
                            }
                        }
                    }
                }
            }
            let _ = fs::remove_file(&tmp_tar);
        }
        if !extracted {
            if let Ok(tf) = File::open(src_path) {
                if extract_tar_reader(tf, target, &emit).is_ok() {
                    extracted = true;
                }
            }
        }
        if !extracted {
            if let Some(res) = run_hidden_command(
                "tar",
                &[
                    "-xf",
                    &src_path.to_string_lossy(),
                    "-C",
                    &target.to_string_lossy(),
                ],
                Duration::from_secs(300),
            ) {
                if res.code == 0 {
                    extracted = true;
                }
            }
        }
        if !extracted {
            return Err(format!(
                "Failed to extract {}: all strategies failed",
                src_path.display()
            ));
        }
    } else if lp.ends_with(".tar.xz") || lp.ends_with(".txz") {
        let mut extracted = false;
        if let Ok(f) = File::open(src_path) {
            let mut reader = BufReader::new(f);
            let mut decomp = Vec::new();
            if lzma_rs::xz_decompress(&mut reader, &mut decomp).is_ok()
                && extract_tar_reader(&decomp[..], target, &emit).is_ok()
            {
                extracted = true;
            }
        }
        if !extracted {
            if let Some(res) = run_hidden_command(
                "tar",
                &[
                    "-xf",
                    &src_path.to_string_lossy(),
                    "-C",
                    &target.to_string_lossy(),
                ],
                Duration::from_secs(300),
            ) {
                if res.code == 0 {
                    extracted = true;
                }
            }
        }
        if !extracted {
            return Err(format!("Failed to extract {}", src_path.display()));
        }
    } else if lp.ends_with(".tar.bz2") || lp.ends_with(".tbz2") {
        let res = run_hidden_command(
            "tar",
            &[
                "-xf",
                &src_path.to_string_lossy(),
                "-C",
                &target.to_string_lossy(),
            ],
            Duration::from_secs(300),
        );
        if !matches!(res, Some(r) if r.code == 0) {
            return Err(format!("Failed to extract {}", src_path.display()));
        }
    } else if lp.ends_with(".tar") {
        let f = File::open(src_path).map_err(|e| e.to_string())?;
        extract_tar_reader(f, target, &emit)?;
    } else {
        let fname = src_path
            .file_name()
            .ok_or_else(|| "Invalid source filename".to_string())?;
        fs::copy(src_path, target.join(fname)).map_err(|e| e.to_string())?;
        if let Some(cb) = progress_cb {
            cb(70, "Package copied");
        }
        return Ok(());
    }

    // Handle up to 3 levels of nested archives
    for _ in 0..3 {
        let mut nested: Option<PathBuf> = None;
        if let Ok(rd) = fs::read_dir(target) {
            for entry in rd.flatten() {
                let fl = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if [
                    ".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz", ".tar", ".zip",
                ]
                .iter()
                .any(|ext| fl.ends_with(ext))
                {
                    nested = Some(entry.path());
                    break;
                }
            }
        }
        let Some(nested_path) = nested else {
            break;
        };
        let tmp_extract = target.with_extension("__nested_tmp");
        let _ = fs::remove_dir_all(&tmp_extract);
        fs::create_dir_all(&tmp_extract).map_err(|e| e.to_string())?;
        if extract_plugin_payload_with_progress(&nested_path, &tmp_extract, None).is_err() {
            let _ = fs::remove_dir_all(&tmp_extract);
            break;
        }
        let _ = fs::remove_file(&nested_path);
        if let Ok(rd) = fs::read_dir(&tmp_extract) {
            for item in rd.flatten() {
                let s = item.path();
                let d = target.join(item.file_name());
                if d.exists() {
                    if d.is_dir() {
                        let _ = fs::remove_dir_all(&d);
                    } else {
                        let _ = fs::remove_file(&d);
                    }
                }
                if fs::rename(&s, &d).is_err() {
                    let _ = copy_dir_recursive(&s, &d);
                }
            }
        }
        let _ = fs::remove_dir_all(&tmp_extract);
    }
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    if src.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            copy_dir_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else {
        fs::copy(src, dst)?;
    }
    Ok(())
}

fn flatten_single_wrapper(target: &Path) {
    for _ in 0..5 {
        let Ok(rd) = fs::read_dir(target) else {
            break;
        };
        let entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        if entries.len() != 1 || !entries[0].is_dir() {
            break;
        }
        let sole = &entries[0];
        let parent = target.parent().unwrap_or(target);
        let bname = target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("bin");
        let tmp_unwrap = parent.join(format!("{}__unwrap_tmp", bname));
        let _ = fs::remove_dir_all(&tmp_unwrap);
        if fs::rename(sole, &tmp_unwrap).is_err() {
            break;
        }
        let _ = fs::remove_dir_all(target);
        let _ = fs::rename(&tmp_unwrap, target);
    }
}

fn install_plugin_binary_impl(
    state: &AppState,
    src_path: &Path,
    target: &Path,
    progress_cb: Option<&dyn Fn(i64, &str)>,
) -> Result<(), String> {
    let lock = state.path_locks.get(target);
    let _guard = lock.lock().unwrap();

    let parent = target.parent().unwrap_or(target);
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let staged = parent.join(format!(
        ".bin-install-{}",
        &Uuid::new_v4().simple().to_string()[..8]
    ));
    let previous = parent.join(format!(
        "{}.previous",
        staged.file_name().unwrap().to_string_lossy()
    ));

    if let Some(cb) = progress_cb {
        cb(2, "Preparing installation...");
    }
    let _ = fs::remove_dir_all(&staged);
    fs::create_dir_all(&staged).map_err(|e| e.to_string())?;
    if let Some(cb) = progress_cb {
        cb(8, "Reading package...");
    }

    let populate_res = (|| -> Result<(), String> {
        extract_plugin_payload_with_progress(src_path, &staged, progress_cb)?;
        if let Some(cb) = progress_cb {
            cb(75, "Normalizing directory structure...");
        }
        flatten_single_wrapper(&staged);
        if let Some(cb) = progress_cb {
            cb(98, "Publishing verified plugin files...");
        }
        let empty = fs::read_dir(&staged)
            .map_err(|e| e.to_string())?
            .next()
            .is_none();
        if empty {
            return Err("The plugin package contains no files".to_string());
        }
        Ok(())
    })();

    if let Err(e) = populate_res {
        let _ = fs::remove_dir_all(&staged);
        return Err(e);
    }

    let mut had_prev = false;
    if target.exists() {
        let _ = fs::remove_dir_all(&previous);
        if let Err(e) = fs::rename(target, &previous) {
            let _ = fs::remove_dir_all(&staged);
            return Err(e.to_string());
        }
        had_prev = true;
    }

    if let Err(e) = fs::rename(&staged, target) {
        if had_prev && previous.exists() {
            let _ = fs::rename(&previous, target);
        }
        let _ = fs::remove_dir_all(&staged);
        return Err(e.to_string());
    }
    if had_prev && previous.exists() {
        let _ = fs::remove_dir_all(&previous);
    }

    state.plugin_registry.invalidate_plugin_cache();
    if let Some(cb) = progress_cb {
        cb(100, "Installation complete");
    }
    Ok(())
}

pub async fn setup_plugin_binary(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let pid = data.get("pluginId").and_then(Value::as_str).unwrap_or("");
    let Some(cfg) = state.plugin_registry.get_plugin_config(pid) else {
        return Json(json!({ "status": "error", "message": "Plugin not found" })).into_response();
    };
    let Some(zip_path) = data.get("zipPath").and_then(Value::as_str) else {
        return Json(json!({ "status": "error", "message": "zipPath required" })).into_response();
    };
    let plugin_dir = PathBuf::from(cfg.get("plugin_dir").and_then(Value::as_str).unwrap_or(""));
    let target = plugin_dir.join("bin");
    let src = PathBuf::from(zip_path);
    let st_c = Arc::clone(&state);

    let res = tokio::task::spawn_blocking(move || {
        install_plugin_binary_impl(&st_c, &src, &target, None)
    })
    .await;
    match res {
        Ok(Ok(())) => Json(json!({ "status": "success" })).into_response(),
        Ok(Err(e)) => {
            state.sys_log(None, "Linux", &format!("[ERROR] setup-plugin-binary failed: {}", e));
            Json(json!({ "status": "error", "message": e })).into_response()
        }
        Err(e) => Json(json!({ "status": "error", "message": e.to_string() })).into_response(),
    }
}

fn set_binary_install_job(state: &AppState, job_id: &str, updates: Map<String, Value>) {
    let mut j = state
        .binary_install_jobs
        .get(job_id)
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    for (k, v) in updates {
        j.insert(k, v);
    }
    j.insert("updated_at".into(), json!(unix_now_secs()));
    let _ = state.binary_install_jobs.set(job_id, Value::Object(j));
}

pub async fn setup_plugin_binary_start(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let pid = data.get("pluginId").and_then(Value::as_str).unwrap_or("");
    let src_path = data.get("zipPath").and_then(Value::as_str).unwrap_or("");
    let Some(cfg) = state.plugin_registry.get_plugin_config(pid) else {
        return Json(json!({ "status": "error", "message": "Plugin not found" })).into_response();
    };
    if src_path.is_empty() || !Path::new(src_path).exists() {
        return Json(json!({ "status": "error", "message": "Source package not found" }))
            .into_response();
    }
    let job_id = Uuid::new_v4().to_string();
    let mut init = Map::new();
    init.insert("status".into(), json!("running"));
    init.insert("progress".into(), json!(0));
    init.insert("message".into(), json!("Queued"));
    init.insert("pluginId".into(), json!(pid));
    init.insert("zipPath".into(), json!(src_path));
    init.insert("error".into(), json!(""));
    set_binary_install_job(&state, &job_id, init);

    let prev = state.binary_install_queued.fetch_add(1, Ordering::SeqCst);
    if prev >= 16 {
        state.binary_install_queued.fetch_sub(1, Ordering::SeqCst);
        let mut fail = Map::new();
        fail.insert("status".into(), json!("failed"));
        fail.insert(
            "message".into(),
            json!("Installation queue is full; retry after a running job completes"),
        );
        set_binary_install_job(&state, &job_id, fail);
        return Json(json!({
            "status": "error",
            "message": "Installation queue is full; retry later",
            "job_id": job_id,
        }))
        .into_response();
    }

    let st_c = Arc::clone(&state);
    let jid_c = job_id.clone();
    let src_pb = PathBuf::from(src_path);
    let target_pb = PathBuf::from(cfg.get("plugin_dir").and_then(Value::as_str).unwrap_or("")).join("bin");

    tokio::spawn(async move {
        let _permit = st_c.binary_install_sem.acquire().await;
        st_c.binary_install_queued.fetch_sub(1, Ordering::SeqCst);

        let st_inner = Arc::clone(&st_c);
        let jid_inner = jid_c.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            let cb = |pct: i64, msg: &str| {
                let mut u = Map::new();
                u.insert("status".into(), json!("running"));
                u.insert("progress".into(), json!(pct));
                u.insert("message".into(), json!(msg));
                set_binary_install_job(&st_inner, &jid_inner, u);
            };
            install_plugin_binary_impl(&st_inner, &src_pb, &target_pb, Some(&cb))
        })
        .await;

        match outcome {
            Ok(Ok(())) => {
                let mut done = Map::new();
                done.insert("status".into(), json!("success"));
                done.insert("progress".into(), json!(100));
                done.insert("message".into(), json!("Installation complete"));
                set_binary_install_job(&st_c, &jid_c, done);
            }
            Ok(Err(e)) => {
                st_c.sys_log(
                    None,
                    "Linux",
                    &format!("[ERROR] setup-plugin-binary-start failed: {}", e),
                );
                let mut fail = Map::new();
                fail.insert("status".into(), json!("failed"));
                fail.insert("message".into(), json!("Installation failed"));
                fail.insert("error".into(), json!(e));
                set_binary_install_job(&st_c, &jid_c, fail);
            }
            Err(e) => {
                let mut fail = Map::new();
                fail.insert("status".into(), json!("failed"));
                fail.insert("message".into(), json!("Installation failed"));
                fail.insert("error".into(), json!(e.to_string()));
                set_binary_install_job(&st_c, &jid_c, fail);
            }
        }
    });

    Json(json!({ "status": "success", "job_id": job_id })).into_response()
}

#[derive(Deserialize)]
pub struct BinaryStatusQuery {
    pub job_id: Option<String>,
}

pub async fn setup_plugin_binary_status(
    State(state): State<Arc<AppState>>,
    Query(q): Query<BinaryStatusQuery>,
) -> Response {
    let job_id = q.job_id.as_deref().unwrap_or("").trim();
    if job_id.is_empty() {
        return Json(json!({ "status": "error", "message": "job_id is required" })).into_response();
    }
    let Some(j) = state.binary_install_jobs.get(job_id) else {
        return Json(json!({ "status": "error", "message": "job not found" })).into_response();
    };
    Json(json!({
        "status": "success",
        "job": {
            "status": j.get("status").and_then(Value::as_str).unwrap_or("running"),
            "progress": j.get("progress").and_then(Value::as_i64).unwrap_or(0),
            "message": j.get("message").and_then(Value::as_str).unwrap_or(""),
            "error": j.get("error").and_then(Value::as_str).unwrap_or(""),
            "pluginId": j.get("pluginId").and_then(Value::as_str).unwrap_or(""),
            "updated_at": j.get("updated_at").cloned().unwrap_or_else(|| json!(0)),
        }
    }))
    .into_response()
}

// ---- Native GUI & Native Java CLI plugins ----

fn run_native_gui_plugin(state: &Arc<AppState>, cfg: &Value) -> Value {
    let plugin_name = get_plugin_name(cfg, "en");
    state.sys_log(None, "Linux", &format!("[SYSTEM] Native GUI launch: {}", plugin_name));
    let plugin_dir = PathBuf::from(cfg.get("plugin_dir").and_then(Value::as_str).unwrap_or(""));

    if cfg.get("java_app").and_then(Value::as_bool).unwrap_or(false) {
        let java_ver = state.java_runtime.get_plugin_java_version(cfg);
        let java_label = state
            .java_runtime
            .runtimes
            .get(&java_ver)
            .map(|r| r.label.clone())
            .unwrap_or_else(|| format!("JRE {}", java_ver));
        let mut java_exe = state.java_runtime.get_java_exe(true, Some(&java_ver));
        if java_exe.is_none() {
            state.sys_log(
                None,
                "Linux",
                &format!("[SYSTEM] {} not found, auto-installing embedded runtime...", java_label),
            );
            if !state.java_runtime.ensure_environment(Some(&java_ver)) {
                return json!({
                    "status": "error",
                    "message": format!("Java runtime setup failed: embedded {} is missing or could not be extracted", java_label)
                });
            }
            java_exe = state.java_runtime.get_java_exe(true, Some(&java_ver));
            if java_exe.is_none() {
                return json!({ "status": "error", "message": "Java 环境不可用" });
            }
        }
        let java_exe = java_exe.unwrap();
        let java_console = state
            .java_runtime
            .get_java_exe(false, Some(&java_ver))
            .unwrap_or_else(|| java_exe.clone());
        let java_home = state.java_runtime.get_java_home(Some(&java_ver));
        let main_jar = cfg.get("main_jar").and_then(Value::as_str).unwrap_or("");
        let jar_path = plugin_dir.join("bin").join(main_jar);
        if !jar_path.is_file() {
            return json!({
                "status": "error",
                "message": format!("JAR 文件未找到: {}，请先安装插件依赖", main_jar)
            });
        }

        let mut jvm_args: Vec<String> = cfg
            .get("jvm_args")
            .and_then(Value::as_str)
            .unwrap_or("")
            .split_whitespace()
            .map(ToString::to_string)
            .collect();
        let linux_prefixes = [
            "-Dswing.crossplatformlaf=com.sun.java.swing.plaf.gtk",
            "-Dsun.java2d.xrender",
            "-Dsun.awt.shell.ShellFolder",
            "-Dswing.defaultlaf=com.sun.java.swing.plaf.gtk",
        ];
        if cfg!(windows) {
            jvm_args.retain(|a| !linux_prefixes.iter().any(|p| a.starts_with(p)));
        }
        let app_args: Vec<String> = cfg
            .get("app_args")
            .and_then(Value::as_str)
            .unwrap_or("")
            .split_whitespace()
            .map(ToString::to_string)
            .collect();

        let java_dir = state.paths.app_install_dir.join("java");
        let _ = fs::create_dir_all(&java_dir);
        let log_file = java_dir.join("gui_stderr.log");
        let mut user_home = resolve_windows_gui_home(&state.paths.app_install_dir);
        if !user_home.is_dir() {
            user_home = std::env::var("USERPROFILE")
                .map(PathBuf::from)
                .unwrap_or_else(|_| java_dir.clone());
        }
        let uh_str = user_home.to_string_lossy().into_owned();
        jvm_args.retain(|a| !a.starts_with("-Duser.dir=") && !a.starts_with("-Duser.home="));
        jvm_args.push(format!("-Duser.home={}", uh_str));

        let working_dir = cfg
            .get("working_dir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|w| plugin_dir.join(w))
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| java_dir.clone());

        let mut cmd = std::process::Command::new(&java_console);
        cmd.args(&jvm_args)
            .arg("-jar")
            .arg(&jar_path)
            .args(&app_args)
            .current_dir(&working_dir)
            .env("HOME", &uh_str)
            .env("USERPROFILE", &uh_str);
        if let Some(ref jh) = java_home {
            cmd.env("JAVA_HOME", jh);
            let old_path = std::env::var("PATH").unwrap_or_default();
            cmd.env("PATH", format!("{};{}", jh.join("bin").display(), old_path));
        }
        if uh_str.len() >= 2 && uh_str.as_bytes()[1] == b':' {
            cmd.env("HOMEDRIVE", &uh_str[..2]);
            cmd.env("HOMEPATH", &uh_str[2..]);
        }
        for key in [
            "DISPLAY",
            "WAYLAND_DISPLAY",
            "XDG_SESSION_TYPE",
            "XDG_RUNTIME_DIR",
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
        ] {
            cmd.env_remove(key);
        }
        if let Ok(lf) = File::create(&log_file) {
            cmd.stderr(Stdio::from(lf));
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
            cmd.creation_flags(0x0800_0000 | 0x0000_0200);
        }

        match cmd.spawn() {
            Ok(mut child) => {
                let pid = child.id();
                state.track_native_pid(pid, None);
                state.sys_log(None, "Linux", &format!("[SYSTEM] Java process PID: {}", pid));
                let st_w = Arc::clone(state);
                std::thread::spawn(move || {
                    let _ = child.wait();
                    st_w.untrack_native_pid(pid, None);
                });
                let st_t = Arc::clone(state);
                let lf_c = log_file.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(3));
                    if let Ok(content) = fs::read_to_string(&lf_c) {
                        for line in content.lines().take(100) {
                            st_t.sys_log(None, "Linux", line);
                        }
                    }
                });
                return json!({ "status": "success", "message": format!("{} 已启动", plugin_name) });
            }
            Err(e) => {
                return json!({ "status": "error", "message": format!("启动失败: {}", e) });
            }
        }
    }

    let launch_cmd_str = cfg
        .get("launch_command")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !launch_cmd_str.is_empty() {
        let jver = cfg
            .get("java_version")
            .and_then(Value::as_str)
            .map(|_| state.java_runtime.get_plugin_java_version(cfg));
        let java_home = if let Some(ref v) = jver {
            if state.java_runtime.get_java_home(Some(v)).is_none()
                && !state.java_runtime.ensure_environment(Some(v))
            {
                return json!({ "status": "error", "message": "Java runtime setup failed" });
            }
            state.java_runtime.get_java_home(Some(v))
        } else {
            None
        };

        let working_dir = cfg
            .get("working_dir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|w| plugin_dir.join(w))
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| plugin_dir.clone());

        let cmd_path = {
            let p = PathBuf::from(launch_cmd_str);
            if p.is_absolute() {
                p
            } else {
                working_dir.join(p)
            }
        };
        if !cmd_path.exists() {
            return json!({
                "status": "error",
                "message": format!("启动文件未找到: {}", launch_cmd_str)
            });
        }
        let app_args = split_non_posix_args(cfg.get("app_args").and_then(Value::as_str).unwrap_or(""));
        let is_bat = cmd_path
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| matches!(s.to_ascii_lowercase().as_str(), "bat" | "cmd"))
            .unwrap_or(false);

        let mut cmd = if cfg!(windows) && is_bat {
            let comspec = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string());
            let mut c = std::process::Command::new(comspec);
            c.arg("/c").arg(&cmd_path).args(&app_args);
            c
        } else {
            let mut c = std::process::Command::new(&cmd_path);
            c.args(&app_args);
            c
        };
        cmd.current_dir(&working_dir);
        if let Some(ref jh) = java_home {
            cmd.env("JAVA_HOME", jh);
            let old_path = std::env::var("PATH").unwrap_or_default();
            cmd.env("PATH", format!("{};{}", jh.join("bin").display(), old_path));
        }
        let log_file = state.paths.app_install_dir.join("java").join("gui_stderr.log");
        if let Some(p) = log_file.parent() {
            let _ = fs::create_dir_all(p);
        }
        if let Ok(lf) = File::create(&log_file) {
            if let Ok(lf2) = lf.try_clone() {
                cmd.stdout(Stdio::from(lf)).stderr(Stdio::from(lf2));
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
            cmd.creation_flags(0x0800_0000 | 0x0000_0200);
        }
        return match cmd.spawn() {
            Ok(mut child) => {
                let pid = child.id();
                state.track_native_pid(pid, None);
                let st_w = Arc::clone(state);
                std::thread::spawn(move || {
                    let _ = child.wait();
                    st_w.untrack_native_pid(pid, None);
                });
                json!({ "status": "success", "message": format!("{} 已启动", plugin_name) })
            }
            Err(e) => json!({ "status": "error", "message": format!("启动失败: {}", e) }),
        };
    }

    json!({ "status": "error", "message": "不支持的 native_gui 插件类型" })
}

async fn run_native_java_cli_plugin(
    state: &Arc<AppState>,
    cfg: &Value,
    data: &Value,
) -> Value {
    let run_start = Local::now();
    let plugin_name = get_plugin_name(cfg, "en");
    let effective_run_id = data
        .get("clientRunId")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    state.sys_log(
        (!effective_run_id.is_empty()).then_some(&effective_run_id),
        "Linux",
        &format!("[SYSTEM] Native Java CLI launch: {}", plugin_name),
    );

    let java_ver = state.java_runtime.get_plugin_java_version(cfg);
    let java_label = state
        .java_runtime
        .runtimes
        .get(&java_ver)
        .map(|r| r.label.clone())
        .unwrap_or_else(|| format!("JRE {}", java_ver));
    let mut java_exe = state.java_runtime.get_java_exe(false, Some(&java_ver));
    if java_exe.is_none() {
        if !state.java_runtime.ensure_environment(Some(&java_ver)) {
            return json!({
                "status": "error",
                "message": format!("Java runtime setup failed: embedded {} is missing or could not be extracted", java_label)
            });
        }
        java_exe = state.java_runtime.get_java_exe(false, Some(&java_ver));
        if java_exe.is_none() {
            return json!({ "status": "error", "message": "Java 环境不可用" });
        }
    }
    let java_exe = java_exe.unwrap();
    let plugin_dir = PathBuf::from(cfg.get("plugin_dir").and_then(Value::as_str).unwrap_or(""));
    let main_jar = cfg.get("main_jar").and_then(Value::as_str).unwrap_or("");
    let jar_path = plugin_dir.join("bin").join(main_jar);
    if !jar_path.is_file() {
        return json!({
            "status": "error",
            "message": format!("JAR 文件未找到: {}，请先安装插件依赖", main_jar)
        });
    }

    let is_r = cfg
        .get("type")
        .and_then(Value::as_str)
        .map(|s| s.to_ascii_lowercase().starts_with('r'))
        .unwrap_or(false);
    let reuse = data.get("resumeFromRunId").is_some()
        || data.get("skipCompleted").and_then(Value::as_bool) == Some(true)
        || data.get("onlySamples").is_some();
    let (host_out_dir, output_exist_ok) = plan_analysis_output(
        state,
        data.get("pluginId").and_then(Value::as_str),
        data.get("outDir").and_then(Value::as_str),
        if is_r { "r_outputs" } else { "cli_outputs" },
        data.get("outputContext").and_then(Value::as_str) == Some("workflow"),
        reuse,
    );

    let params = data
        .get("params")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let visible_files: HashSet<String> = data
        .get("_visibleFileParams")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
        .unwrap_or_default();
    let param_defs = cfg
        .get("parameters")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut file_params: Vec<(String, Vec<Value>)> = Vec::new();
    for p in &param_defs {
        if p.get("type").and_then(Value::as_str) != Some("file") {
            continue;
        }
        let pid = p.get("id").and_then(Value::as_str).unwrap_or("");
        if !visible_files.is_empty() && !visible_files.contains(pid) {
            continue;
        }
        if p.get("showWhen").is_some() && !evaluate_show_when(p.get("showWhen"), &params, &param_defs) {
            continue;
        }
        let val_list: Vec<Value> = match params.get(pid) {
            Some(Value::Array(arr)) => arr.iter().filter(|v| !v.is_null() && v.as_str() != Some("")).cloned().collect(),
            Some(v) if !v.is_null() && v.as_str() != Some("") => vec![v.clone()],
            _ => Vec::new(),
        };
        if val_list.is_empty() && p.get("required").and_then(Value::as_bool).unwrap_or(false) {
            return json!({
                "status": "error",
                "message": format!("缺少必要文件: {}", p.get("label").map(display_name).unwrap_or_else(|| pid.to_string()))
            });
        }
        for item in &val_list {
            if let Some(s) = item.as_str().filter(|s| !s.is_empty()) {
                if !Path::new(s).exists() {
                    return json!({ "status": "error", "message": format!("输入文件不存在: {}", s) });
                }
            }
        }
        file_params.push((pid.to_string(), val_list));
    }

    let execution_mode = cfg
        .get("execution_mode")
        .and_then(Value::as_str)
        .unwrap_or("loop");
    let mut tasks: Vec<(Map<String, Value>, String)> = Vec::new();
    if execution_mode == "merge" {
        let mut tp = params.clone();
        for (pid, files) in &file_params {
            tp.insert(pid.clone(), Value::Array(files.clone()));
        }
        let sample = file_params
            .first()
            .and_then(|(_, fs)| fs.first())
            .and_then(Value::as_str)
            .map(|s| format!("{}_combined_analysis", extract_sample_name(s)))
            .unwrap_or_else(|| "analysis_task".to_string());
        tasks.push((tp, sample));
    } else {
        let passthrough: HashSet<String> = cfg
            .get("loop_passthrough_file_params")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
            .unwrap_or_default();
        if cfg.get("loop_strict_pairing").and_then(Value::as_bool).unwrap_or(false) {
            let counts: HashSet<usize> = file_params
                .iter()
                .filter(|(pid, fs)| !passthrough.contains(pid) && fs.len() > 1)
                .map(|(_, fs)| fs.len())
                .collect();
            if counts.len() > 1 {
                let details: Vec<String> = file_params
                    .iter()
                    .filter(|(pid, fs)| !passthrough.contains(pid) && !fs.is_empty())
                    .map(|(pid, fs)| format!("{}={}", pid, fs.len()))
                    .collect();
                return json!({
                    "status": "error",
                    "message": format!("循环文件数量不匹配（{}）。多文件参数必须数量一致；单个文件可在全部循环中共用。", details.join(", "))
                });
            }
        }
        let max_cycles = file_params
            .iter()
            .filter(|(pid, _)| !passthrough.contains(pid))
            .map(|(_, fs)| fs.len())
            .max()
            .unwrap_or(1)
            .max(1);
        for i in 0..max_cycles {
            let mut snap = params.clone();
            let mut current_sample = format!("result_{}", i + 1);
            let mut found_var = false;
            for (pid, files) in &file_params {
                if passthrough.contains(pid) {
                    snap.insert(pid.clone(), Value::Array(files.clone()));
                    continue;
                }
                if files.is_empty() {
                    snap.insert(pid.clone(), Value::Null);
                    continue;
                }
                let target = if files.len() > 1 {
                    found_var = true;
                    current_sample = extract_sample_name(&normalize_show_when_scalar(Some(&files[i % files.len()])));
                    files[i % files.len()].clone()
                } else {
                    if !found_var {
                        current_sample = extract_sample_name(&normalize_show_when_scalar(Some(&files[0])));
                    }
                    files[0].clone()
                };
                snap.insert(pid.clone(), target);
            }
            tasks.push((snap, current_sample));
        }
    }

    let render_template_arg = |tmpl: &str, tparams: &Map<String, Value>, sname: &str| -> String {
        let mut val = tmpl
            .replace("{output_dir}", &host_out_dir.to_string_lossy())
            .replace("{sample_name}", sname)
            .replace("{plugin_dir}", &plugin_dir.to_string_lossy());
        for (k, v) in tparams {
            val = val.replace(&format!("{{{}}}", k), &normalize_show_when_scalar(Some(v)));
        }
        val.replace('/', std::path::MAIN_SEPARATOR_STR)
    };

    let build_app_args = |tparams: &Map<String, Value>, sname: &str| -> Vec<String> {
        if let Some(arr) = cfg.get("arg_templates").and_then(Value::as_array) {
            let mut out = Vec::new();
            for item in arr {
                if let Some(obj) = item.as_object() {
                    if obj.get("showWhen").is_some()
                        && !evaluate_show_when(obj.get("showWhen"), tparams, &param_defs)
                    {
                        continue;
                    }
                    let rendered = render_template_arg(
                        obj.get("value").and_then(Value::as_str).unwrap_or(""),
                        tparams,
                        sname,
                    )
                    .trim()
                    .to_string();
                    if rendered.is_empty() {
                        continue;
                    }
                    if obj.get("split").and_then(Value::as_bool).unwrap_or(false) {
                        out.extend(split_non_posix_args(&rendered));
                    } else {
                        out.push(rendered);
                    }
                } else if let Some(s) = item.as_str() {
                    let rendered = render_template_arg(s, tparams, sname).trim().to_string();
                    if !rendered.is_empty() {
                        out.push(rendered);
                    }
                }
            }
            return out;
        }
        let cmd = render_template_arg(
            cfg.get("command_template").and_then(Value::as_str).unwrap_or(""),
            tparams,
            sname,
        );
        if cmd.is_empty() {
            Vec::new()
        } else {
            split_non_posix_args(&cmd)
        }
    };

    let jvm_args = split_non_posix_args(cfg.get("jvm_args").and_then(Value::as_str).unwrap_or(""));
    let java_home = state.java_runtime.get_java_home(Some(&java_ver));
    let cwd = plugin_dir.join(cfg.get("working_dir").and_then(Value::as_str).unwrap_or("bin"));

    let mut failed_tasks = Vec::new();
    let mut completed_tasks = 0usize;
    let mut stopped_by_user = false;
    let mut log_path: Option<PathBuf> = None;

    for (idx, (tparams, sname)) in tasks.iter().enumerate() {
        if state.is_run_cancelled(&effective_run_id) {
            stopped_by_user = true;
            break;
        }
        if idx == 0 {
            if let Err(e) = prepare_analysis_output(state, &host_out_dir, output_exist_ok) {
                return json!({ "status": "error", "message": e });
            }
            log_path = Some(host_out_dir.join(format!(
                "PrimiGenius.{}.log",
                run_start.format("%Y-%m-%d_%H-%M-%S")
            )));
        }
        let t_start = Instant::now();
        let start_dt = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
        let app_args = build_app_args(tparams, sname);
        let mut cmd_list: Vec<String> = vec![java_exe.to_string_lossy().into_owned()];
        cmd_list.extend(jvm_args.clone());
        cmd_list.push("-jar".into());
        cmd_list.push(jar_path.to_string_lossy().into_owned());
        cmd_list.extend(app_args);

        let rid_opt = (!effective_run_id.is_empty()).then_some(effective_run_id.as_str());
        state.sys_log(
            rid_opt,
            "Linux",
            &format!("[SYSTEM] === Running Native Java Task {}/{}: {} ===", idx + 1, tasks.len(), sname),
        );
        state.sys_log(rid_opt, "Linux", &format!("[CMD] {}", cmd_list.join(" ")));

        let lp_ref = log_path.as_ref().unwrap();
        let mut lf = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(lp_ref)
            .ok();
        if let Some(ref mut f) = lf {
            let _ = writeln!(f, "============================================================");
            let _ = writeln!(f, " PrimiGenius Native Java Execution Log");
            let _ = writeln!(f, "============================================================");
            let _ = writeln!(f, "Tool Name    : {}", plugin_name);
            let _ = writeln!(f, "Java Runtime : {}", java_label);
            let _ = writeln!(f, "Task Name    : {}", sname);
            let _ = writeln!(f, "Start Time   : {}", start_dt);
            let _ = writeln!(f, "Command      : {}", cmd_list.join(" "));
            let plines = build_parameter_log_lines(cfg, tparams);
            if !plines.is_empty() {
                let _ = writeln!(f, "Parameters   :");
                for pl in plines {
                    let _ = writeln!(f, "{}", pl);
                }
            }
            let _ = writeln!(f, "------------------------------------------------------------\n");
        }

        let mut exit_code: i32 = -1;
        let mut proc_cmd = tokio::process::Command::new(&cmd_list[0]);
        proc_cmd
            .args(&cmd_list[1..])
            .current_dir(&cwd)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(ref jh) = java_home {
            proc_cmd.env("JAVA_HOME", jh);
            let old_path = std::env::var("PATH").unwrap_or_default();
            proc_cmd.env("PATH", format!("{};{}", jh.join("bin").display(), old_path));
        }
        #[cfg(windows)]
        {
            proc_cmd.creation_flags(0x0800_0000);
        }
        if let Ok(child) = proc_cmd.spawn() {
            let pid = child.id().unwrap_or(0);
            if pid > 0 {
                state.track_native_pid(pid, rid_opt);
                if state.is_run_cancelled(&effective_run_id) {
                    terminate_native_pid(pid);
                }
            }
            let out_res = child.wait_with_output().await;
            if pid > 0 {
                state.untrack_native_pid(pid, rid_opt);
            }
            if let Ok(out) = out_res {
                exit_code = out.status.code().unwrap_or(-1);
                let combined = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                );
                for line in combined.lines() {
                    let t = line.trim_end();
                    if !t.is_empty() {
                        state.sys_log(rid_opt, "Linux", t);
                        if let Some(ref mut f) = lf {
                            let _ = writeln!(f, "{}", t);
                        }
                    }
                }
            }
        }
        let dur_str = format_duration(t_start.elapsed().as_secs());
        if let Some(ref mut f) = lf {
            let _ = writeln!(f, "\n------------------------------------------------------------");
            let _ = writeln!(f, "End Time     : {}", Local::now().format("%Y-%m-%d %H:%M:%S"));
            let _ = writeln!(f, "Total Time   : {}", dur_str);
        }
        if state.is_run_cancelled(&effective_run_id) {
            stopped_by_user = true;
            if let Some(ref mut f) = lf {
                let _ = writeln!(f, "Status       : CANCELLED");
            }
            break;
        } else if exit_code != 0 {
            failed_tasks.push(sname.clone());
            if let Some(ref mut f) = lf {
                let _ = writeln!(f, "Status       : FAILED ({})", exit_code);
            }
        } else {
            completed_tasks += 1;
            if let Some(ref mut f) = lf {
                let _ = writeln!(f, "Status       : SUCCESS");
            }
        }
        if let Some(ref mut f) = lf {
            let _ = writeln!(f, "============================================================");
        }
    }

    let prepared_od = log_path.as_ref().map(|_| host_out_dir.as_path());
    if stopped_by_user {
        let skipped = tasks.len().saturating_sub(completed_tasks + failed_tasks.len());
        let msg = if tasks.len() > 1 {
            format!("任务已停止（已完成 {}/{}，已跳过后续样本）", completed_tasks, tasks.len())
        } else {
            "任务已停止".to_string()
        };
        return with_out_dir(
            json!({
                "status": "cancelled",
                "cancelled": true,
                "completed": completed_tasks,
                "total": tasks.len(),
                "skipped": skipped,
                "message": msg,
            }),
            prepared_od,
        );
    }
    if !failed_tasks.is_empty() {
        let lp_name = log_path
            .as_ref()
            .and_then(|p| p.file_name())
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        return with_out_dir(
            json!({
                "status": "error",
                "message": format!("{}/{} 个任务失败: {}\n请查看输出目录中的 {} 日志文件了解详情。", failed_tasks.len(), tasks.len(), failed_tasks.iter().take(5).cloned().collect::<Vec<_>>().join(", "), lp_name)
            }),
            prepared_od,
        );
    }
    with_out_dir(json!({ "status": "success" }), prepared_od)
}

// ---- /run-plugin + /analysis/* + /stop-container ----

pub async fn run_plugin(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    state.active_analysis_requests.fetch_add(1, Ordering::SeqCst);
    let resp = run_plugin_inner(&state, data).await;
    state.active_analysis_requests.fetch_sub(1, Ordering::SeqCst);
    resp
}

async fn run_plugin_inner(state: &Arc<AppState>, mut data: Value) -> Response {
    if data.get("async").and_then(Value::as_bool) == Some(true) {
        let mut effective_run_id = data
            .get("clientRunId")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("run-{}", Uuid::new_v4().simple()));
        if effective_run_id.is_empty() {
            effective_run_id = format!("run-{}", Uuid::new_v4().simple());
        }
        if let Some(obj) = data.as_object_mut() {
            obj.insert("clientRunId".into(), json!(effective_run_id));
            obj.remove("async");
        }
        let pid = data.get("pluginId").and_then(Value::as_str).unwrap_or("");
        let cfg = state.plugin_registry.get_plugin_config(pid);
        let pname = cfg
            .as_ref()
            .map(|c| get_plugin_name(c, "en"))
            .unwrap_or_else(|| pid.to_string());
        let is_r = cfg
            .as_ref()
            .and_then(|c| c.get("type"))
            .and_then(Value::as_str)
            .map(|s| s.to_ascii_lowercase().starts_with('r'))
            .unwrap_or(false);
        let exec_mode = cfg
            .as_ref()
            .and_then(|c| c.get("execution_mode"))
            .and_then(Value::as_str)
            .unwrap_or("loop");

        state.analysis_queue.register_job(
            &effective_run_id,
            pid,
            &pname,
            if is_r { "r" } else { "linux" },
            exec_mode,
            data.get("outDir").and_then(Value::as_str).unwrap_or(""),
            1,
            data.clone(),
            data.get("resumeFromRunId").and_then(Value::as_str),
        );
        state.register_active_run(&effective_run_id);

        let st_c = Arc::clone(state);
        let payload_c = data.clone();
        tokio::spawn(async move {
            let _permit = st_c.analysis_async_sem.acquire().await;
            st_c.active_analysis_requests.fetch_add(1, Ordering::SeqCst);
            let _ = execute_run_plugin(&st_c, payload_c).await;
            st_c.active_analysis_requests.fetch_sub(1, Ordering::SeqCst);
        });

        return Json(json!({
            "status": "queued",
            "runId": effective_run_id,
            "queue": state.analysis_queue.queue_snapshot(),
        }))
        .into_response();
    }

    let val = execute_run_plugin(state, data).await;
    Json(val).into_response()
}

pub async fn execute_run_plugin(state: &Arc<AppState>, mut data: Value) -> Value {
    let run_start = Local::now();
    let resume_from_run_id = data
        .get("resumeFromRunId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    if !resume_from_run_id.is_empty() {
        if let Some(prior_job) = state.analysis_queue.get_job(&resume_from_run_id) {
            if let Some(mut merged) = prior_job
                .get("request_payload")
                .and_then(Value::as_object)
                .cloned()
            {
                if let Some(cur_obj) = data.as_object() {
                    for (k, v) in cur_obj {
                        if !v.is_null() && k != "clientRunId" {
                            merged.insert(k.clone(), v.clone());
                        }
                    }
                    if data
                        .get("outDir")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .is_empty()
                    {
                        if let Some(od) = prior_job.get("out_dir").filter(|v| !v.is_null()) {
                            merged.insert("outDir".into(), od.clone());
                        }
                    }
                    if let Some(cid) = cur_obj.get("clientRunId") {
                        merged.insert("clientRunId".into(), cid.clone());
                    }
                    merged.insert("resumeFromRunId".into(), json!(resume_from_run_id));
                }
                data = Value::Object(merged);
            }
        }
    }

    let effective_run_id = data
        .get("clientRunId")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("run-{}", Uuid::new_v4().simple()));
    if let Some(obj) = data.as_object_mut() {
        obj.insert("clientRunId".into(), json!(effective_run_id));
    }

    state.register_active_run(&effective_run_id);
    let mut slot_acquired = false;
    let mut linux_textarea_temp_files: Vec<PathBuf> = Vec::new();
    let mut actual_out_dir: Option<PathBuf> = None;

    let result: Value = async {
        let plugin_id = data.get("pluginId").and_then(Value::as_str).unwrap_or("");
        state.sys_log(
            Some(&effective_run_id),
            "Linux",
            &format!(
                "[SYSTEM] run_plugin request: {}",
                json!({ "pluginId": plugin_id, "outDir": data.get("outDir") })
            ),
        );
        let Some(mut cfg) = state.plugin_registry.get_plugin_config(plugin_id) else {
            state.sys_log(
                Some(&effective_run_id),
                "Linux",
                &format!("[ERROR] Plugin config not found for id: {}", plugin_id),
            );
            return json!({ "status": "error", "message": "Plugin not found on server" });
        };

        let run_mode = cfg.get("run_mode").and_then(Value::as_str).unwrap_or("");
        if run_mode == "native_gui" {
            return run_native_gui_plugin(state, &cfg);
        }
        if run_mode == "native_java_cli" {
            return run_native_java_cli_plugin(state, &cfg, &data).await;
        }

        if !state.podman_manager.is_engine_ready().await {
            state.sys_log(
                Some(&effective_run_id),
                "Linux",
                "[ERROR] run_plugin: Docker client unavailable",
            );
            return json!({ "status": "error", "message": "Docker 未启动" });
        }
        let client = state.podman_manager.engine_client();

        let is_r_plugin = cfg
            .get("type")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase().starts_with('r'))
            .unwrap_or(false);
        if is_r_plugin {
            let old_img = cfg
                .get("docker_image")
                .cloned()
                .unwrap_or(Value::Null);
            if let Some(obj) = cfg.as_object_mut() {
                obj.insert("configured_docker_image".into(), old_img);
                obj.insert("docker_image".into(), json!(R_DOCKER_IMAGE));
            }
        } else if cfg.get("docker_image").and_then(Value::as_str).unwrap_or("").is_empty() {
            if let Some(obj) = cfg.as_object_mut() {
                obj.insert("docker_image".into(), json!(R_DOCKER_IMAGE));
            }
        }

        let mut img = cfg
            .get("docker_image")
            .and_then(Value::as_str)
            .unwrap_or(R_DOCKER_IMAGE)
            .to_string();
        if img == R_DOCKER_IMAGE {
            if let Ok(resolved_r_id) = state.offline_r.ensure().await {
                img = resolved_r_id;
                if let Some(obj) = cfg.as_object_mut() {
                    obj.insert("docker_image".into(), json!(img));
                }
            }
        }

        state.sys_log(
            Some(&effective_run_id),
            "Linux",
            &format!("[SYSTEM] Task received: {}", plugin_id),
        );

        let image_cached = state.image_exists_cache.read().unwrap().contains(&img);
        if !image_cached {
            let found = client
                .inspect_image(&img, Duration::from_secs(10))
                .await
                .ok()
                .flatten()
                .is_some();
            if found {
                state.image_exists_cache.write().unwrap().insert(img.clone());
            } else if img == R_CUSTOM_IMAGE {
                if let Ok(r_id) = state.offline_r.ensure().await {
                    img = r_id;
                    if let Some(obj) = cfg.as_object_mut() {
                        obj.insert("docker_image".into(), json!(img));
                    }
                    state.image_exists_cache.write().unwrap().insert(img.clone());
                } else {
                    img = R_DOCKER_IMAGE.to_string();
                    if let Some(obj) = cfg.as_object_mut() {
                        obj.insert("docker_image".into(), json!(img));
                    }
                    if client
                        .inspect_image(&img, Duration::from_secs(10))
                        .await
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        state.image_exists_cache.write().unwrap().insert(img.clone());
                    } else {
                        return json!({
                            "status": "error",
                            "error_type": "docker_pull_required",
                            "docker_image": img,
                            "message": format!("请先在镜像管理中下载 R 基础镜像: {}", img)
                        });
                    }
                }
            } else {
                state.sys_log(
                    Some(&effective_run_id),
                    "Linux",
                    &format!("[SYSTEM] Image {} not found locally, attempting to pull...", img),
                );
                if try_build_plugin_image(state, &client, &cfg, &img).await {
                    state.sys_log(
                        Some(&effective_run_id),
                        "Linux",
                        &format!("[SYSTEM] Using auto-built local image: {}", img),
                    );
                } else if let Err(e) = pull_image_with_fallback(state, &img, Some(&effective_run_id), "Linux").await {
                    return json!({
                        "status": "error",
                        "error_type": "docker_pull_failed",
                        "docker_image": img,
                        "message": format!("无法拉取 Docker 镜像: {} ({})", img, e)
                    });
                }
            }
        }

        let internal_out_dir = "/workspace";
        let execution_mode = cfg
            .get("execution_mode")
            .and_then(Value::as_str)
            .unwrap_or("loop")
            .to_string();
        let params = data
            .get("params")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let visible_file_set: HashSet<String> = data
            .get("_visibleFileParams")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
            .unwrap_or_default();
        let param_defs = cfg
            .get("parameters")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let mut file_params: Vec<(String, Vec<Value>)> = Vec::new();
        for p in &param_defs {
            if p.get("type").and_then(Value::as_str) != Some("file") {
                continue;
            }
            let pid = p.get("id").and_then(Value::as_str).unwrap_or("");
            if !visible_file_set.is_empty() && !visible_file_set.contains(pid) {
                continue;
            }
            if p.get("showWhen").is_some()
                && !evaluate_show_when(p.get("showWhen"), &params, &param_defs)
            {
                continue;
            }
            let val_list: Vec<Value> = match params.get(pid) {
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter(|v| !v.is_null() && v.as_str() != Some(""))
                    .cloned()
                    .collect(),
                Some(v) if !v.is_null() && v.as_str() != Some("") => vec![v.clone()],
                _ => Vec::new(),
            };
            if val_list.is_empty() && p.get("required").and_then(Value::as_bool).unwrap_or(false) {
                return json!({
                    "status": "error",
                    "message": format!("缺少必要文件: {}", p.get("label").map(display_name).unwrap_or_else(|| pid.to_string()))
                });
            }
            file_params.push((pid.to_string(), val_list));
        }

        fn check_files_exist(items: &[Value]) -> Option<String> {
            for item in items {
                if let Some(sub) = item.as_array() {
                    if let Some(err) = check_files_exist(sub) {
                        return Some(err);
                    }
                } else if let Some(s) = item.as_str().filter(|s| !s.is_empty()) {
                    if !Path::new(s).exists() {
                        let bname = Path::new(s)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or(s);
                        return Some(format!(
                            "输入文件不存在: {}\n路径: {}\n请检查文件是否已被移动或删除。",
                            bname, s
                        ));
                    }
                }
            }
            None
        }
        for (_, val_list) in &file_params {
            if let Some(err) = check_files_exist(val_list) {
                return json!({ "status": "error", "message": err });
            }
        }

        let mut tasks: Vec<(Map<String, Value>, String)> = Vec::new();
        if execution_mode == "merge" {
            let mut tp = params.clone();
            for (pid, files) in &file_params {
                tp.insert(pid.clone(), Value::Array(files.clone()));
            }
            let sample = file_params
                .first()
                .and_then(|(_, fs)| fs.first())
                .and_then(Value::as_str)
                .map(|s| format!("{}_combined_analysis", extract_sample_name(s)))
                .unwrap_or_else(|| "analysis_task".to_string());
            tasks.push((tp, sample));
        } else {
            let passthrough: HashSet<String> = cfg
                .get("loop_passthrough_file_params")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
                .unwrap_or_default();
            if cfg.get("loop_strict_pairing").and_then(Value::as_bool).unwrap_or(false) {
                let multi_counts: HashSet<usize> = file_params
                    .iter()
                    .filter(|(pid, fs)| !passthrough.contains(pid) && fs.len() > 1)
                    .map(|(_, fs)| fs.len())
                    .collect();
                if multi_counts.len() > 1 {
                    let details: Vec<String> = file_params
                        .iter()
                        .filter(|(pid, fs)| !passthrough.contains(pid) && !fs.is_empty())
                        .map(|(pid, fs)| format!("{}={}", pid, fs.len()))
                        .collect();
                    return json!({
                        "status": "error",
                        "message": format!("循环文件数量不匹配（{}）。多文件参数必须数量一致；单个文件可在全部循环中共用。", details.join(", "))
                    });
                }
            }
            let max_cycles = file_params
                .iter()
                .filter(|(pid, _)| !passthrough.contains(pid))
                .map(|(_, fs)| fs.len())
                .max()
                .unwrap_or(1)
                .max(1);
            for i in 0..max_cycles {
                let mut snap = params.clone();
                let mut current_sample = format!("result_{}", i + 1);
                let mut found_var = false;
                for (pid, files) in &file_params {
                    if passthrough.contains(pid) {
                        snap.insert(pid.clone(), Value::Array(files.clone()));
                        continue;
                    }
                    if files.is_empty() {
                        snap.insert(pid.clone(), Value::Null);
                        continue;
                    }
                    let target = if files.len() > 1 {
                        found_var = true;
                        let item = &files[i % files.len()];
                        current_sample = extract_sample_name(&normalize_show_when_scalar(Some(item)));
                        item.clone()
                    } else {
                        if !found_var {
                            current_sample = extract_sample_name(&normalize_show_when_scalar(Some(&files[0])));
                        }
                        files[0].clone()
                    };
                    snap.insert(pid.clone(), target);
                }
                tasks.push((snap, current_sample));
            }
        }

        let all_generated_count = tasks.len();
        let mut pre_completed_samples: Vec<String> = Vec::new();
        let skip_completed = data.get("skipCompleted").and_then(Value::as_bool) == Some(true)
            || !resume_from_run_id.is_empty();
        let only_samples_set: HashSet<String> = data
            .get("onlySamples")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default();

        let (host_out_dir, output_exist_ok) = plan_analysis_output(
            state,
            Some(plugin_id),
            data.get("outDir").and_then(Value::as_str),
            if is_r_plugin { "r_outputs" } else { "cli_outputs" },
            data.get("outputContext").and_then(Value::as_str) == Some("workflow"),
            !resume_from_run_id.is_empty()
                || data.get("skipCompleted").and_then(Value::as_bool) == Some(true)
                || data.get("onlySamples").is_some(),
        );
        let existing_out_dir = (output_exist_ok && host_out_dir.is_dir()).then(|| host_out_dir.clone());

        if skip_completed || !only_samples_set.is_empty() {
            let already_done = if skip_completed {
                state.analysis_queue.resolve_completed_samples_for_resume(
                    (!resume_from_run_id.is_empty()).then_some(resume_from_run_id.as_str()),
                    Some(&host_out_dir),
                    Some(plugin_id),
                )
            } else {
                HashSet::new()
            };
            tasks.retain(|(_tp, sname)| {
                if !only_samples_set.is_empty() && !only_samples_set.contains(sname) {
                    pre_completed_samples.push(sname.clone());
                    return false;
                }
                if skip_completed && already_done.contains(sname) {
                    pre_completed_samples.push(sname.clone());
                    state.sys_log(
                        Some(&effective_run_id),
                        "Linux",
                        &format!("[RESUME] Skipping already completed sample: {}", sname),
                    );
                    return false;
                }
                true
            });
        }

        let mut queue_payload = json!({
            "pluginId": plugin_id,
            "params": data.get("params").cloned().unwrap_or_else(|| json!({})),
            "outDir": existing_out_dir.as_ref().map(|p| p.to_string_lossy().into_owned())
                .or_else(|| data.get("outDir").and_then(Value::as_str).map(ToString::to_string)),
            "_visibleFileParams": visible_file_set.iter().cloned().collect::<Vec<_>>(),
            "threads": data.get("threads").cloned().unwrap_or(Value::Null),
            "outputContext": data.get("outputContext").cloned().unwrap_or(Value::Null),
        });
        state.analysis_queue.register_job(
            &effective_run_id,
            plugin_id,
            &get_plugin_name(&cfg, "en"),
            if is_r_plugin { "r" } else { "linux" },
            &execution_mode,
            existing_out_dir
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned())
                .as_deref()
                .unwrap_or(""),
            all_generated_count,
            queue_payload.clone(),
            (!resume_from_run_id.is_empty()).then_some(resume_from_run_id.as_str()),
        );
        for ds in &pre_completed_samples {
            state.analysis_queue.record_sample_progress(
                &effective_run_id,
                existing_out_dir.as_ref().map(|p| p.to_string_lossy().into_owned()).as_deref(),
                Some(plugin_id),
                None,
                Some(ds),
                None,
                None,
            );
        }

        if tasks.is_empty() {
            if let Some(ref eod) = existing_out_dir {
                state.register_authorized_output_root(eod);
                actual_out_dir = Some(eod.clone());
            }
            state.analysis_queue.finish_job(
                &effective_run_id,
                "success",
                "所有样本均已完成，无需重复运行",
                existing_out_dir.as_ref().map(|p| p.to_string_lossy().into_owned()).as_deref(),
            );
            return json!({
                "status": "success",
                "runId": effective_run_id,
                "completed": pre_completed_samples.len(),
                "total": all_generated_count,
                "completedSamples": pre_completed_samples,
                "failedSamples": [],
                "message": "所有样本均已完成",
            });
        }

        let st_chk = Arc::clone(state);
        if !state
            .analysis_queue
            .acquire_slot(&effective_run_id, move |rid| st_chk.is_run_cancelled(rid))
            .await
        {
            return json!({
                "status": "cancelled",
                "cancelled": true,
                "runId": effective_run_id,
                "completed": pre_completed_samples.len(),
                "total": all_generated_count,
                "skipped": tasks.len(),
                "completedSamples": pre_completed_samples,
                "failedSamples": [],
                "canResume": !pre_completed_samples.is_empty(),
                "message": "任务在排队阶段已停止",
            });
        }
        slot_acquired = true;

        let mut shell_bin = cfg
            .get("shell")
            .and_then(Value::as_str)
            .unwrap_or("bash")
            .trim()
            .to_ascii_lowercase();
        if shell_bin != "bash" && shell_bin != "sh" {
            shell_bin = "bash".into();
        }
        let force_shell_entrypoint = cfg
            .get("force_shell_entrypoint")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let mut tool_version_info = fallback_tool_version(&cfg);
        let version_cmd = build_version_command(&cfg);
        let plugin_dir_str = cfg
            .get("plugin_dir")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !version_cmd.is_empty() {
            let mut ver_binds = vec![format!("{}:/scripts:ro", plugin_dir_str)];
            if cfg.get("local_binary").and_then(Value::as_bool).unwrap_or(false) {
                ver_binds.push(format!("{}:/tool_root:rw", Path::new(&plugin_dir_str).join("bin").display()));
            }
            let mut ver_payload = json!({
                "Image": img,
                "Cmd": ["-c", &version_cmd],
                "User": "0",
                "HostConfig": {
                    "Binds": ver_binds,
                    "LogConfig": { "Type": "json-file" },
                }
            });
            if force_shell_entrypoint {
                ver_payload["Entrypoint"] = json!([&shell_bin]);
            } else {
                ver_payload["Cmd"] = json!([&shell_bin, "-c", &version_cmd]);
            }
            if let Ok(vcid) = client.create_container(None, ver_payload, Duration::from_secs(15)).await {
                if client.start_container(&vcid).await.is_ok() {
                    let _ = client.wait_container(&vcid, Some(Duration::from_secs(30))).await;
                    if let Ok(raw) = client.container_logs_once(&vcid, None, None, false).await {
                        let mut text = String::new();
                        for (_s, chunk) in demux_docker_stream(&raw) {
                            text.push_str(&String::from_utf8_lossy(&chunk));
                        }
                        let parsed = parse_tool_version_output(&text, &cfg);
                        if !parsed.is_empty() {
                            tool_version_info = parsed;
                        }
                    }
                }
                let _ = client.remove_container(&vcid, true).await;
            }
        }

        let mut completed_tasks = pre_completed_samples.len();
        let mut completed_samples = pre_completed_samples;
        let mut failed_tasks: Vec<String> = Vec::new();
        let mut stopped_by_user = false;
        let mut log_path: Option<PathBuf> = None;

        for (idx, (mut task_params, sample_name)) in tasks.into_iter().enumerate() {
            if state.is_run_cancelled(&effective_run_id) {
                stopped_by_user = true;
                break;
            }
            if idx == 0 {
                match prepare_analysis_output(state, &host_out_dir, output_exist_ok) {
                    Ok(od) => {
                        actual_out_dir = Some(od.clone());
                        queue_payload["outDir"] = json!(od.to_string_lossy().into_owned());
                        let mut upd = Map::new();
                        upd.insert("out_dir".into(), queue_payload["outDir"].clone());
                        upd.insert("request_payload".into(), queue_payload.clone());
                        let _ = state.analysis_queue.update_job(&effective_run_id, upd);
                        log_path = Some(od.join(format!(
                            "PrimiGenius.{}.log",
                            run_start.format("%Y-%m-%d_%H-%M-%S")
                        )));
                    }
                    Err(e) => return json!({ "status": "error", "message": e }),
                }
            }

            let t_start = Instant::now();
            let start_dt = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
            state.analysis_queue.record_sample_progress(
                &effective_run_id,
                Some(&host_out_dir.to_string_lossy()),
                Some(plugin_id),
                Some(&sample_name),
                None,
                None,
                None,
            );
            state.sys_log(
                Some(&effective_run_id),
                "Linux",
                &format!(
                    "[SYSTEM] === Running Task {}/{}: {} ===",
                    idx + 1,
                    all_generated_count.max(1),
                    sample_name
                ),
            );

            let mut volumes: Vec<(PathBuf, String, &'static str)> = vec![
                (PathBuf::from(&plugin_dir_str), "/scripts".into(), "ro"),
                (host_out_dir.clone(), internal_out_dir.into(), "rw"),
            ];
            if cfg.get("local_binary").and_then(Value::as_bool).unwrap_or(false) {
                volumes.push((PathBuf::from(&plugin_dir_str).join("bin"), "/tool_root".into(), "ro"));
            }
            let scripts_dir = Path::new(&plugin_dir_str).join("scripts");
            if scripts_dir.is_dir() {
                volumes.push((scripts_dir, "/tool_root/scripts".into(), "ro"));
            }
            if let Some(cdir) = cfg.get("cache_dir").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let cache_host = Path::new(&plugin_dir_str).join(cdir);
                let _ = fs::create_dir_all(&cache_host);
                volumes.push((cache_host, "/cache".into(), "rw"));
            }

            let mut mount_counter = 0usize;
            let mut path_mapping: HashMap<PathBuf, String> = HashMap::new();
            let mut dir_mapping: HashMap<PathBuf, String> = HashMap::new();

            let mut get_mapped_path = |host_p: &str| -> String {
                let abs = resolve_real_path(Path::new(host_p));
                if let Some(c) = path_mapping.get(&abs) {
                    return c.clone();
                }
                let parent = abs.parent().unwrap_or(&abs).to_path_buf();
                let mp = if let Some(existing) = dir_mapping.get(&parent) {
                    existing.clone()
                } else {
                    let norm_p = parent.to_string_lossy().to_ascii_lowercase();
                    let found_existing = volumes
                        .iter()
                        .find(|(vh, _, _)| vh.to_string_lossy().to_ascii_lowercase() == norm_p)
                        .map(|(_, bind, _)| bind.clone());
                    let chosen = if let Some(eb) = found_existing {
                        eb
                    } else {
                        let m = format!("/data/mnt_{}", mount_counter);
                        mount_counter += 1;
                        volumes.push((parent.clone(), m.clone(), "ro"));
                        m
                    };
                    dir_mapping.insert(parent, chosen.clone());
                    chosen
                };
                let safe_name = abs
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("input");
                let c_path = format!("{}/{}", mp, safe_name);
                path_mapping.insert(abs, c_path.clone());
                c_path
            };

            let mut cmd = cfg
                .get("command_template")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mut bin_dir = cfg
                .get("binary_subdir")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if cfg.get("local_binary").and_then(Value::as_bool).unwrap_or(false) {
                if let Some(bn) = cfg.get("binary_name").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    let (full_bin, rel_bin) = find_binary_path(Path::new(&plugin_dir_str), bn);
                    if let (Some(_fb), Some(rb)) = (full_bin, rel_bin) {
                        bin_dir = rb;
                    }
                }
            }
            cmd = cmd
                .replace("{output_dir}", internal_out_dir)
                .replace("{binary_dir}", &bin_dir);
            if bin_dir.is_empty() {
                cmd = cmd.replace("/tool_root//", "/tool_root/");
            }

            let mut path_arguments: HashMap<String, Vec<String>> = HashMap::new();
            path_arguments.insert("{sample_name}".into(), vec![sample_name.clone()]);

            let mut hidden_ids = HashSet::new();
            for p in &param_defs {
                let pid = p.get("id").and_then(Value::as_str).unwrap_or("");
                if pid.is_empty() {
                    continue;
                }
                if p.get("type").and_then(Value::as_str) == Some("file")
                    && !visible_file_set.is_empty()
                    && !visible_file_set.contains(pid)
                {
                    hidden_ids.insert(pid.to_string());
                } else if p.get("showWhen").is_some()
                    && !evaluate_show_when(p.get("showWhen"), &task_params, &param_defs)
                {
                    hidden_ids.insert(pid.to_string());
                }
            }

            for p in &param_defs {
                if p.get("type").and_then(Value::as_str) == Some("textarea") {
                    let pid = p.get("id").and_then(Value::as_str).unwrap_or("");
                    if hidden_ids.contains(pid) {
                        continue;
                    }
                    if let Some(text) = task_params.get(pid).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        let tmp_name = format!(
                            ".primigenius_input_{}_{}_{}.txt",
                            idx + 1,
                            pid,
                            Uuid::new_v4().simple()
                        );
                        let tmp_path = host_out_dir.join(&tmp_name);
                        if fs::write(&tmp_path, text).is_ok() {
                            linux_textarea_temp_files.push(tmp_path);
                            task_params.insert(
                                pid.to_string(),
                                Value::String(format!("{}/{}", internal_out_dir, tmp_name)),
                            );
                        }
                    }
                }
            }

            fn map_item_rec(val: &Value, f: &mut dyn FnMut(&str) -> String) -> Vec<String> {
                fn rec(v: &Value, f: &mut dyn FnMut(&str) -> String, out: &mut Vec<String>) {
                    if let Some(arr) = v.as_array() {
                        for c in arr {
                            rec(c, f, out);
                        }
                    } else if let Some(s) = v.as_str().filter(|s| !s.is_empty()) {
                        out.push(f(s));
                    }
                }
                let mut out = Vec::new();
                rec(val, f, &mut out);
                out
            }

            let mut mapped_nonfile_ids = HashSet::new();
            let indexed_tok_re = |pid: &str| Regex::new(&format!(r"\{{{}\[\d+\]\}}", regex::escape(pid))).ok();

            for p in &param_defs {
                let pid = p.get("id").and_then(Value::as_str).unwrap_or("");
                let ptype = p.get("type").and_then(Value::as_str).unwrap_or("");
                let val_opt = task_params.get(pid);
                if hidden_ids.contains(pid) {
                    if matches!(ptype, "file" | "directory") {
                        cmd = cmd.replace(&format!("{{{}}}", pid), "");
                        if let Some(re) = indexed_tok_re(pid) {
                            cmd = re.replace_all(&cmd, "").into_owned();
                        }
                    }
                    continue;
                }
                if matches!(ptype, "file" | "directory") {
                    let mut mapped_paths = Vec::new();
                    if let Some(val) = val_opt.filter(|v| !v.is_null()) {
                        if let Some(arr) = val.as_array() {
                            for (index, item) in arr.iter().enumerate() {
                                let g = map_item_rec(item, &mut get_mapped_path);
                                if !g.is_empty() {
                                    path_arguments.insert(format!("{{{pid}[{index}]}}"), g.clone());
                                    mapped_paths.extend(g);
                                }
                            }
                            if !mapped_paths.is_empty() {
                                path_arguments.insert(format!("{{{pid}}}"), mapped_paths.clone());
                            }
                        } else {
                            mapped_paths = map_item_rec(val, &mut get_mapped_path);
                            if !mapped_paths.is_empty() {
                                path_arguments.insert(format!("{{{pid}}}"), mapped_paths.clone());
                            }
                        }
                    }
                    if mapped_paths.is_empty() {
                        cmd = cmd.replace(&format!("{{{}}}", pid), "");
                        if let Some(re) = indexed_tok_re(pid) {
                            cmd = re.replace_all(&cmd, "").into_owned();
                        }
                    }
                } else if p.get("map_existing_path").and_then(Value::as_bool).unwrap_or(false) {
                    if let Some(s) = val_opt.and_then(Value::as_str) {
                        let stripped = s.trim().trim_matches(|c| c == '"' || c == '\'');
                        let tp = Path::new(stripped);
                        if tp.is_absolute() && tp.is_file() {
                            let mp = get_mapped_path(stripped);
                            path_arguments.insert(format!("{{{pid}}}"), vec![mp]);
                            mapped_nonfile_ids.insert(pid.to_string());
                        }
                    }
                }
            }

            cmd = render_command_parameters(
                &cmd,
                &param_defs,
                &task_params,
                &hidden_ids,
                &mapped_nonfile_ids,
                Some(&|v, d| is_show_when_checked(v, Some(d))),
            );
            cmd = clean_command(&cmd);

            let out_ext = cfg
                .get("output_extension")
                .and_then(Value::as_str)
                .unwrap_or("txt");
            let outfile_name = format!("{}.{}", sample_name, out_ext);
            let internal_outfile = format!("{}/{}", internal_out_dir, outfile_name);
            let host_outfile = host_out_dir.join(&outfile_name);
            let cleanup_outfile = cmd.contains("{output_file}") && !host_outfile.exists();
            path_arguments.insert("{output_file}".into(), vec![internal_outfile]);

            let default_cpus = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1);
            let raw_threads = data
                .get("threads")
                .filter(|v| !v.is_null() && v.as_str() != Some(""))
                .or_else(|| {
                    params
                        .get("threads")
                        .filter(|v| !v.is_null() && v.as_str() != Some(""))
                })
                .or_else(|| {
                    param_defs
                        .iter()
                        .find(|p| p.get("id").and_then(Value::as_str) == Some("threads"))
                        .and_then(|p| p.get("default"))
                });
            let (threads_display, threads_env_val) = match raw_threads {
                Some(Value::String(s)) if matches!(s.trim().to_ascii_lowercase().as_str(), "auto" | "automatic") => {
                    ("AUTO".to_string(), default_cpus.to_string())
                }
                Some(v) => {
                    let n = to_finite_float(Some(v)).map(|f| f as usize).unwrap_or(default_cpus);
                    (n.to_string(), n.to_string())
                }
                None => (default_cpus.to_string(), default_cpus.to_string()),
            };

            cmd = cmd.replace("{threads}", &threads_display);
            cmd = render_linux_path_arguments(&cmd, &path_arguments);
            let user_cmd = cmd.clone();
            state.sys_log(Some(&effective_run_id), "Linux", &format!("[CMD] {}", user_cmd));

            if !path_mapping.is_empty() {
                let mut checks = Vec::new();
                for (host_f, cont_f) in &path_mapping {
                    let cont_dir = cont_f.rsplit_once('/').map(|(d, _)| d).unwrap_or("/data");
                    let bname = host_f.file_name().and_then(|s| s.to_str()).unwrap_or("file");
                    checks.push(format!(
                        "if [ ! -e {cf} ]; then echo {msg} >&2; ls -la {cd}/ 2>&1 | head -3 >&2; exit 1; fi",
                        cf = posix_shlex_quote(cont_f),
                        msg = posix_shlex_quote(&format!("[PrimiGenius] ERROR: 容器内无法访问文件: {} ({})", bname, cont_f)),
                        cd = posix_shlex_quote(cont_dir)
                    ));
                }
                cmd = format!("{} && {}", checks.join(" && "), cmd);
            }

            let pre_task_snapshot = snapshot_output_dir(&host_out_dir);
            let lp_ref = log_path.as_ref().unwrap();
            let lf = Arc::new(Mutex::new(
                fs::OpenOptions::new().create(true).append(true).open(lp_ref).ok(),
            ));
            if let Ok(mut guard) = lf.lock() {
                if let Some(ref mut f) = *guard {
                    let _ = writeln!(f, "============================================================");
                    let _ = writeln!(f, " PrimiGenius Execution Log");
                    let _ = writeln!(f, "============================================================");
                    let _ = writeln!(f, "Tool Name    : {}", get_plugin_name(&cfg, "en"));
                    let _ = writeln!(f, "Tool Version : {}", tool_version_info);
                    let _ = writeln!(f, "Task Name    : {}", sample_name);
                    let _ = writeln!(f, "Start Time   : {}", start_dt);
                    let _ = writeln!(f, "Command      : {}", user_cmd);
                    for pl in build_parameter_log_lines(&cfg, &task_params) {
                        let _ = writeln!(f, "{}", pl);
                    }
                    let _ = writeln!(f, "------------------------------------------------------------\n");
                }
            }

            let mut envs: HashMap<String, String> = HashMap::new();
            for k in [
                "OMP_NUM_THREADS",
                "OPENBLAS_NUM_THREADS",
                "MKL_NUM_THREADS",
                "NUMEXPR_NUM_THREADS",
                "VECLIB_MAXIMUM_THREADS",
                "THREADS",
            ] {
                envs.insert(k.to_string(), threads_env_val.clone());
            }

            let linux_scratch = state
                .wsl_rlibs_accel
                .prepare_container_scratch(
                    &state.podman_manager,
                    &format!("linux_{}", &Uuid::new_v4().simple().to_string()[..10]),
                    &|m| state.sys_log(Some(&effective_run_id), "Linux", m),
                )
                .await;
            if let Some(ref sp) = linux_scratch {
                volumes.push((PathBuf::from(sp), CONTAINER_SCRATCH_DIR.into(), "rw"));
                apply_scratch_env(&mut envs);
            }

            let env_vec: Vec<String> = envs.iter().map(|(k, v)| format!("{}={}", k, v)).collect();
            let mounts_json: Vec<Value> = volumes
                .iter()
                .map(|(src, dst, mode)| {
                    json!({
                        "Type": "bind",
                        "Source": src.to_string_lossy().into_owned(),
                        "Target": dst,
                        "ReadOnly": *mode == "ro",
                    })
                })
                .collect();

            let raw_pname = get_plugin_name(&cfg, "en").replace(' ', "-");
            let safe_linux_name: String = raw_pname
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
                .take(80)
                .collect();
            let cont_name = if safe_linux_name.is_empty() {
                None
            } else {
                Some(format!(
                    "primigenius-{}-{}-{}",
                    safe_linux_name,
                    unix_now_secs() as u64,
                    &Uuid::new_v4().simple().to_string()[..6]
                ))
            };

            let mut create_payload = json!({
                "Image": img,
                "Env": env_vec,
                "User": "0",
                "Labels": {
                    "primigenius.plugin_id": plugin_id,
                    "primigenius.run_id": effective_run_id,
                },
                "HostConfig": {
                    "Mounts": mounts_json,
                    "LogConfig": { "Type": "json-file" },
                }
            });
            if force_shell_entrypoint {
                create_payload["Entrypoint"] = json!([&shell_bin]);
                create_payload["Cmd"] = json!(["-c", &cmd]);
            } else {
                create_payload["Cmd"] = json!([&shell_bin, "-c", &cmd]);
            }

            if state.is_run_cancelled(&effective_run_id) {
                stopped_by_user = true;
                state.wsl_rlibs_accel.cleanup_container_scratch(&state.podman_manager, linux_scratch.as_deref());
                break;
            }

            let created_cid = match client
                .create_container(cont_name.as_deref(), create_payload, Duration::from_secs(30))
                .await
            {
                Ok(id) => id,
                Err(e) => {
                    failed_tasks.push(sample_name.clone());
                    state.analysis_queue.record_sample_progress(
                        &effective_run_id,
                        Some(&host_out_dir.to_string_lossy()),
                        Some(plugin_id),
                        None,
                        None,
                        Some(&sample_name),
                        None,
                    );
                    state.wsl_rlibs_accel.cleanup_container_scratch(&state.podman_manager, linux_scratch.as_deref());
                    state.sys_log(Some(&effective_run_id), "Linux", &format!("[ERROR] Container create failed: {}", e));
                    continue;
                }
            };

            state
                .running_containers
                .write()
                .unwrap()
                .insert(effective_run_id.clone(), created_cid.clone());
            let _ = state.docker_events_tx.send(
                json!({
                    "Type": "container",
                    "Action": "create",
                    "id": created_cid,
                    "from": img,
                    "run_id": effective_run_id,
                })
                .to_string(),
            );

            let mut exit_code: i64 = -1;
            if !state.is_run_cancelled(&effective_run_id) {
                let stop_flag = LogStreamStop::new();
                let cursor = Arc::new(Mutex::new(LogCursor::new()));
                let st_l = Arc::clone(state);
                let rid_l = effective_run_id.clone();
                let lf_l = Arc::clone(&lf);
                let log_handle = spawn_container_log_stream_task(
                    Arc::clone(state),
                    client.clone(),
                    created_cid.clone(),
                    Arc::clone(&stop_flag),
                    Arc::clone(&cursor),
                    move |line| {
                        let trimmed = line.trim();
                        st_l.sys_log(Some(&rid_l), "Linux", trimmed);
                        if let Ok(mut g) = lf_l.lock() {
                            if let Some(ref mut f) = *g {
                                let _ = writeln!(f, "{}", line);
                            }
                        }
                    },
                );
                if client.start_container(&created_cid).await.is_ok() {
                    let _ = state.docker_events_tx.send(
                        json!({ "Type": "container", "Action": "start", "id": created_cid, "from": img })
                            .to_string(),
                    );
                    exit_code = robust_container_wait(state, &client, &created_cid, None)
                        .await
                        .unwrap_or(-1);
                }
                stop_flag.trigger();
                let _ = tokio::time::timeout(Duration::from_secs(5), log_handle).await;
                let st_f = Arc::clone(state);
                let rid_f = effective_run_id.clone();
                let lf_f = Arc::clone(&lf);
                collect_final_logs(&client, &created_cid, &cursor, |line| {
                    let trimmed = line.trim();
                    st_f.sys_log(Some(&rid_f), "Linux", trimmed);
                    if let Ok(mut g) = lf_f.lock() {
                        if let Some(ref mut f) = *g {
                            let _ = writeln!(f, "{}", line);
                        }
                    }
                })
                .await;
            } else {
                stopped_by_user = true;
            }

            let dur_str = format_duration(t_start.elapsed().as_secs());
            if let Ok(mut guard) = lf.lock() {
                if let Some(ref mut f) = *guard {
                    let _ = writeln!(f, "\n------------------------------------------------------------");
                    let _ = writeln!(f, "End Time     : {}", Local::now().format("%Y-%m-%d %H:%M:%S"));
                    let _ = writeln!(f, "Total Time   : {}", dur_str);
                }
            }

            if state.is_run_cancelled(&effective_run_id) || stopped_by_user {
                stopped_by_user = true;
                if let Ok(mut g) = lf.lock() {
                    if let Some(ref mut f) = *g {
                        let _ = writeln!(f, "Status       : CANCELLED ⏹");
                        let _ = writeln!(f, "============================================================");
                    }
                }
                if cleanup_outfile && host_outfile.is_file() {
                    let _ = fs::remove_file(&host_outfile);
                }
            } else if exit_code != 0 {
                failed_tasks.push(sample_name.clone());
                state.analysis_queue.record_sample_progress(
                    &effective_run_id,
                    Some(&host_out_dir.to_string_lossy()),
                    Some(plugin_id),
                    None,
                    None,
                    Some(&sample_name),
                    None,
                );
                if let Ok(mut g) = lf.lock() {
                    if let Some(ref mut f) = *g {
                        let _ = writeln!(f, "Status       : FAILED ❌");
                        let _ = writeln!(f, "============================================================");
                    }
                }
                if cleanup_outfile && host_outfile.is_file() {
                    let _ = fs::remove_file(&host_outfile);
                }
            } else {
                completed_tasks += 1;
                completed_samples.push(sample_name.clone());
                state.analysis_queue.record_sample_progress(
                    &effective_run_id,
                    Some(&host_out_dir.to_string_lossy()),
                    Some(plugin_id),
                    None,
                    Some(&sample_name),
                    None,
                    None,
                );
                if let Ok(mut g) = lf.lock() {
                    if let Some(ref mut f) = *g {
                        let _ = writeln!(f, "Status       : SUCCESS ✅");
                        let _ = writeln!(f, "============================================================");
                    }
                }
                state.sys_log(
                    Some(&effective_run_id),
                    "Linux",
                    &format!("[SYSTEM] Task {} Completed successfully in {}. ✅", sample_name, dur_str),
                );
                let host_vol_strings: Vec<String> = volumes
                    .iter()
                    .map(|(vh, _, _)| vh.to_string_lossy().into_owned())
                    .collect();
                let hod_c = host_out_dir.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    strip_mount_paths_in_outputs(
                        &hod_c,
                        &host_vol_strings,
                        Some(&pre_task_snapshot),
                        None,
                    );
                })
                .await;
            }

            {
                let mut rc = state.running_containers.write().unwrap();
                if rc.get(&effective_run_id).map(String::as_str) == Some(created_cid.as_str()) {
                    rc.remove(&effective_run_id);
                }
            }
            let short_cid = &created_cid[..created_cid.len().min(12)];
            let renamed = if safe_linux_name.is_empty() {
                format!("primigenius-linux-{}", short_cid)
            } else {
                format!("primigenius-{}-{}", safe_linux_name, short_cid)
            };
            let _ = client.rename_container(&created_cid, &renamed).await;
            schedule_container_cleanup(Arc::clone(state), created_cid);
            state
                .wsl_rlibs_accel
                .cleanup_container_scratch(&state.podman_manager, linux_scratch.as_deref());

            if stopped_by_user {
                break;
            }
        }

        if stopped_by_user {
            let skipped = all_generated_count.saturating_sub(completed_tasks + failed_tasks.len());
            let msg = if all_generated_count > 1 {
                format!(
                    "任务已停止（已完成 {}/{}，已跳过后续样本）",
                    completed_tasks, all_generated_count
                )
            } else {
                "任务已停止".to_string()
            };
            state.analysis_queue.finish_job(
                &effective_run_id,
                "cancelled",
                &msg,
                actual_out_dir.as_ref().map(|p| p.to_string_lossy().into_owned()).as_deref(),
            );
            return json!({
                "status": "cancelled",
                "cancelled": true,
                "runId": effective_run_id,
                "completed": completed_tasks,
                "total": all_generated_count,
                "skipped": skipped,
                "completedSamples": completed_samples,
                "failedSamples": failed_tasks,
                "canResume": completed_tasks > 0 && completed_tasks < all_generated_count,
                "message": msg,
            });
        }
        if !failed_tasks.is_empty() {
            let lp_name = log_path
                .as_ref()
                .and_then(|p| p.file_name())
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            let fail_msg = format!(
                "{}/{} 个任务失败: {}\n请查看输出目录中的 {} 日志文件了解详情。",
                failed_tasks.len(),
                all_generated_count,
                failed_tasks.iter().take(5).cloned().collect::<Vec<_>>().join(", "),
                lp_name
            );
            state.analysis_queue.finish_job(
                &effective_run_id,
                "failed",
                &fail_msg,
                Some(&host_out_dir.to_string_lossy()),
            );
            return json!({
                "status": "error",
                "runId": effective_run_id,
                "completed": completed_tasks,
                "total": all_generated_count,
                "completedSamples": completed_samples,
                "failedSamples": failed_tasks,
                "canResume": completed_tasks > 0,
                "message": fail_msg,
            });
        }
        state.analysis_queue.finish_job(
            &effective_run_id,
            "success",
            "completed",
            Some(&host_out_dir.to_string_lossy()),
        );
        json!({
            "status": "success",
            "runId": effective_run_id,
            "completed": completed_tasks,
            "total": all_generated_count,
            "completedSamples": completed_samples,
            "failedSamples": [],
        })
    }
    .await;

    if slot_acquired {
        state.analysis_queue.release_slot(&effective_run_id);
    }
    state.finish_active_run(&effective_run_id);
    for tmp in linux_textarea_temp_files {
        let _ = fs::remove_file(tmp);
    }
    with_out_dir(result, actual_out_dir.as_deref())
}

#[derive(Deserialize)]
pub struct JobsQuery {
    pub limit: Option<usize>,
}

pub async fn list_analysis_jobs(
    State(state): State<Arc<AppState>>,
    Query(q): Query<JobsQuery>,
) -> Response {
    let limit = q.limit.unwrap_or(50);
    Json(json!({
        "status": "success",
        "jobs": state.analysis_queue.list_jobs(limit),
        "queue": state.analysis_queue.queue_snapshot(),
    }))
    .into_response()
}

pub async fn get_analysis_job(
    State(state): State<Arc<AppState>>,
    AxumPath(run_id): AxumPath<String>,
) -> Response {
    let Some(job) = state.analysis_queue.get_job(&run_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "Analysis job not found" })),
        )
            .into_response();
    };
    Json(json!({
        "status": "success",
        "job": job,
        "queue": state.analysis_queue.queue_snapshot(),
    }))
    .into_response()
}

pub async fn analysis_queue_config_get(State(state): State<Arc<AppState>>) -> Response {
    Json(json!({
        "status": "success",
        "queue": state.analysis_queue.queue_snapshot(),
    }))
    .into_response()
}

pub async fn analysis_queue_config_post(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let raw = data.get("max_concurrent").and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
    });
    let Some(val) = raw else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": "max_concurrent must be an integer between 1 and 8" })),
        )
            .into_response();
    };
    match state.analysis_queue.set_max_concurrent(val) {
        Ok(limit) => Json(json!({
            "status": "success",
            "max_concurrent": limit,
            "queue": state.analysis_queue.queue_snapshot(),
        }))
        .into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": e })),
        )
            .into_response(),
    }
}

pub async fn enqueue_analysis_job(
    State(state): State<Arc<AppState>>,
    Json(mut payload): Json<Value>,
) -> Response {
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("async".into(), Value::Bool(true));
    }
    run_plugin(State(state), Json(payload)).await
}

pub async fn resume_analysis_job(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let source_run_id = data
        .get("runId")
        .or_else(|| data.get("resumeFromRunId"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if source_run_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": "runId is required to resume" })),
        )
            .into_response();
    }
    let Some(prior_job) = state.analysis_queue.get_job(&source_run_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": format!("Unknown analysis runId: {}", source_run_id) })),
        )
            .into_response();
    };
    let mut resume_payload = prior_job
        .get("request_payload")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    resume_payload.insert("resumeFromRunId".into(), json!(source_run_id));
    resume_payload.insert("skipCompleted".into(), json!(true));
    let new_run_id = data
        .get("clientRunId")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("run-{}", Uuid::new_v4().simple()));
    resume_payload.insert("clientRunId".into(), json!(new_run_id));
    if let Some(only) = data.get("onlySamples").filter(|v| !v.is_null()) {
        resume_payload.insert("onlySamples".into(), only.clone());
    }
    if data.get("async").and_then(Value::as_bool) == Some(true) {
        resume_payload.insert("async".into(), json!(true));
        return run_plugin(State(state), Json(Value::Object(resume_payload))).await;
    }
    state.active_analysis_requests.fetch_add(1, Ordering::SeqCst);
    let val = execute_run_plugin(&state, Value::Object(resume_payload)).await;
    state.active_analysis_requests.fetch_sub(1, Ordering::SeqCst);
    Json(val).into_response()
}

pub async fn stop_container(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let run_id = data
        .get("runId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let container_id = data
        .get("containerId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if run_id.is_empty() && container_id.is_empty() {
        return Json(json!({ "status": "error", "message": "runId or containerId required" }))
            .into_response();
    }

    if !run_id.is_empty() {
        let marked = state.mark_run_cancelled(&run_id);
        let native_pid = state.running_native_pids.lock().unwrap().get(&run_id).copied();
        if let Some(pid) = native_pid {
            tokio::task::spawn_blocking(move || terminate_native_pid(pid)).await.ok();
            state.untrack_native_pid(pid, Some(&run_id));
            state.sys_log(
                None,
                "Linux",
                &format!("[SYSTEM] Stopped native process for runId={} via stop API", run_id),
            );
            return Json(json!({ "status": "success", "cancelled": true })).into_response();
        }
        let cid_opt = state.running_containers.read().unwrap().get(&run_id).cloned();
        let Some(cid) = cid_opt else {
            if marked {
                return Json(json!({ "status": "success", "cancelled": true })).into_response();
            }
            return Json(json!({ "status": "error", "message": "Unknown runId or already finished" }))
                .into_response();
        };
        if !state.podman_manager.is_engine_ready().await {
            if marked {
                return Json(json!({ "status": "success", "cancelled": true })).into_response();
            }
            return Json(json!({ "status": "error", "message": "Docker 未启动" })).into_response();
        }
        let client = state.podman_manager.engine_client();
        match client.kill_container(&cid).await {
            Ok(()) => {
                state
                    .running_containers
                    .write()
                    .unwrap()
                    .retain(|_, v| v != &cid);
                state.sys_log(
                    None,
                    "Linux",
                    &format!("[SYSTEM] Killed container {} and cancelled runId={} via stop API", cid, run_id),
                );
                return Json(json!({ "status": "success", "cancelled": true })).into_response();
            }
            Err(e) => {
                if marked {
                    return Json(json!({ "status": "success", "cancelled": true })).into_response();
                }
                return Json(json!({ "status": "error", "message": e })).into_response();
            }
        }
    }

    if !state.podman_manager.is_engine_ready().await {
        return Json(json!({ "status": "error", "message": "Docker 未启动" })).into_response();
    }
    let client = state.podman_manager.engine_client();
    let label_rid = client
        .inspect_container(&container_id, Duration::from_secs(5))
        .await
        .ok()
        .flatten()
        .and_then(|v| {
            v.get("Config")
                .and_then(|c| c.get("Labels"))
                .and_then(|l| l.get("primigenius.run_id"))
                .and_then(Value::as_str)
                .map(ToString::to_string)
        });
    state.mark_container_runs_cancelled(&container_id, label_rid.as_deref());
    match client.kill_container(&container_id).await {
        Ok(()) => {
            state
                .running_containers
                .write()
                .unwrap()
                .retain(|_, v| v != &container_id);
            Json(json!({ "status": "success", "cancelled": true })).into_response()
        }
        Err(e) => Json(json!({ "status": "error", "message": e })).into_response(),
    }
}
