use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::Json;
use encoding_rs::{GB18030, WINDOWS_1252};
use serde_json::{json, Map, Value};

use crate::config::{slash_path, AppState};

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileSig {
    mtime_ns: u128,
    size: u64,
    is_file: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct DirEntrySig {
    name: String,
    mtime_ns: Option<u128>,
    size: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum InstallSig {
    LocalBinaryInstalled(Option<FileSig>, PathBuf, Option<FileSig>),
    LocalBinaryMissing(Option<FileSig>, Option<FileSig>, Option<Vec<DirEntrySig>>),
    NativeGuiJava(Option<FileSig>),
    NativeGuiCmd(Option<FileSig>),
    NativeGuiAlways,
    NativeJavaCli(Option<FileSig>),
    Webapp(Option<FileSig>),
    None,
}

#[derive(Clone)]
struct CachedPluginEntry {
    plugin_id: String,
    config_sig: FileSig,
    r_image: String,
    install_sig: InstallSig,
    resolved_binary: Option<PathBuf>,
    cfg: Value,
}

pub fn stat_sig(path: &Path) -> Option<FileSig> {
    let meta = fs::metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(FileSig {
        mtime_ns,
        size: meta.len(),
        is_file: meta.is_file(),
    })
}

fn dir_entries_sig(path: &Path) -> Option<Vec<DirEntrySig>> {
    let entries = fs::read_dir(path).ok()?;
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Ok(meta) = entry.metadata() {
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos());
            items.push(DirEntrySig {
                name,
                mtime_ns,
                size: Some(meta.len()),
            });
        } else {
            items.push(DirEntrySig {
                name,
                mtime_ns: None,
                size: None,
            });
        }
    }
    items.sort_by(|a, b| a.name.cmp(&b.name));
    Some(items)
}

fn walk_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        let mut subdirs = Vec::new();
        let mut files = Vec::new();
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                subdirs.push(p);
            } else if p.is_file() {
                files.push(p);
            }
        }
        files.sort();
        subdirs.sort();
        out.extend(files);
        for d in subdirs.into_iter().rev() {
            stack.push(d);
        }
    }
    out
}

pub fn find_binary_path(plugin_dir: &Path, binary_name: &str) -> (Option<PathBuf>, Option<String>) {
    let bin_root = plugin_dir.join("bin");
    if !bin_root.exists() {
        return (None, None);
    }

    let rel_dir = |file: &Path| -> String {
        let parent = file.parent().unwrap_or(&bin_root);
        let rel = parent.strip_prefix(&bin_root).unwrap_or(Path::new(""));
        let s = slash_path(rel);
        if s == "." {
            String::new()
        } else {
            s
        }
    };

    let all_files = walk_files(&bin_root);

    // Pass 1: exact name match
    for f in &all_files {
        if f.file_name().and_then(|s| s.to_str()) == Some(binary_name) {
            return (Some(f.clone()), Some(rel_dir(f)));
        }
    }
    // Pass 2: case-insensitive exact match
    let bn_lower = binary_name.to_ascii_lowercase();
    for f in &all_files {
        if f.file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase() == bn_lower)
            .unwrap_or(false)
        {
            return (Some(f.clone()), Some(rel_dir(f)));
        }
    }
    // Pass 3: prefix match
    for f in &all_files {
        if let Some(fname) = f.file_name().and_then(|s| s.to_str()) {
            if fname.starts_with(binary_name)
                && !fname.ends_with(".zip")
                && !fname.ends_with(".json")
            {
                return (Some(f.clone()), Some(rel_dir(f)));
            }
        }
    }
    // Pass 4: inner bin/bin subdirectory exact match
    let inner_bin = bin_root.join("bin");
    if inner_bin.is_dir() {
        for f in walk_files(&inner_bin) {
            if f.file_name().and_then(|s| s.to_str()) == Some(binary_name) {
                return (Some(f.clone()), Some(rel_dir(&f)));
            }
        }
    }
    (None, None)
}

pub fn get_plugin_name(cfg: &Value, lang: &str) -> String {
    match cfg.get("name") {
        Some(Value::Object(map)) => map
            .get(lang)
            .or_else(|| map.get("en"))
            .or_else(|| map.get("zh"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

pub fn load_json_file(path: &Path) -> Result<Value, String> {
    let raw = fs::read(path).map_err(|e| e.to_string())?;
    let stripped = raw.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&raw);
    if let Ok(text) = std::str::from_utf8(stripped) {
        if let Ok(val) = serde_json::from_str::<Value>(text) {
            return Ok(val);
        }
    }
    let (decoded_gb, _, had_err_gb) = GB18030.decode(&raw);
    if !had_err_gb {
        if let Ok(val) = serde_json::from_str::<Value>(&decoded_gb) {
            return Ok(val);
        }
    }
    let (decoded_latin, _, _) = WINDOWS_1252.decode(&raw);
    if let Ok(val) = serde_json::from_str::<Value>(&decoded_latin) {
        return Ok(val);
    }
    let lossy = String::from_utf8_lossy(stripped);
    serde_json::from_str::<Value>(&lossy).map_err(|e| e.to_string())
}

pub fn extract_sample_name(raw_name: &str) -> String {
    let mut filename = Path::new(raw_name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(raw_name)
        .to_string();
    for ext in [
        ".fq.gz",
        ".fastq.gz",
        ".fq",
        ".fastq",
        ".gz",
        ".pdb",
        ".pdbqt",
        ".bam",
        ".sam",
        ".fasta",
        ".fa",
        ".txt",
        ".csv",
    ] {
        if let Some(stem) = filename.strip_suffix(ext) {
            filename = stem.to_string();
            break;
        }
    }
    for suffix in ["_1", "_2", "_R1", "_R2", ".1", ".2"] {
        if let Some(stem) = filename.strip_suffix(suffix) {
            filename = stem.to_string();
            break;
        }
    }
    filename.replace(' ', "_")
}

pub fn format_duration(seconds: u64) -> String {
    let h = seconds / 3600;
    let m = (seconds % 3600) / 60;
    let s = seconds % 60;
    format!("{}:{:02}:{:02}", h, m, s)
}

fn plugin_install_sig(
    ppath: &Path,
    cfg: &Map<String, Value>,
    resolved_binary: Option<&Path>,
) -> InstallSig {
    if cfg
        .get("local_binary")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        let bin_root = ppath.join("bin");
        let bin_sig = stat_sig(&bin_root);
        let is_installed = cfg
            .get("is_installed")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if is_installed {
            if let Some(rb) = resolved_binary {
                return InstallSig::LocalBinaryInstalled(
                    bin_sig,
                    rb.to_path_buf(),
                    stat_sig(rb),
                );
            }
        }
        return InstallSig::LocalBinaryMissing(
            bin_sig,
            stat_sig(&bin_root.join("bin")),
            dir_entries_sig(&bin_root),
        );
    }

    match cfg.get("run_mode").and_then(|v| v.as_str()) {
        Some("native_gui") => {
            if cfg
                .get("java_app")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                let main_jar = cfg.get("main_jar").and_then(|v| v.as_str()).unwrap_or("");
                InstallSig::NativeGuiJava(stat_sig(&ppath.join("bin").join(main_jar)))
            } else {
                let launch = cfg
                    .get("launch_command")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !launch.is_empty() {
                    let launch_path = if Path::new(launch).is_absolute() {
                        PathBuf::from(launch)
                    } else {
                        let wd = cfg
                            .get("working_dir")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        ppath.join(wd).join(launch)
                    };
                    InstallSig::NativeGuiCmd(stat_sig(&launch_path))
                } else {
                    InstallSig::NativeGuiAlways
                }
            }
        }
        Some("native_java_cli") => {
            let main_jar = cfg.get("main_jar").and_then(|v| v.as_str()).unwrap_or("");
            InstallSig::NativeJavaCli(stat_sig(&ppath.join("bin").join(main_jar)))
        }
        Some("webapp") => {
            let entry = cfg
                .get("webapp_entry")
                .and_then(|v| v.as_str())
                .unwrap_or("index.html");
            InstallSig::Webapp(stat_sig(&ppath.join(entry)))
        }
        _ => InstallSig::None,
    }
}

const REGISTRY_SYNC_DEBOUNCE: Duration = Duration::from_millis(1500);

struct RegistryCache {
    root: Option<PathBuf>,
    last_r_image: String,
    last_sync: Option<Instant>,
    entries: HashMap<PathBuf, CachedPluginEntry>,
    by_id: HashMap<String, PathBuf>,
    config_path_cache: HashMap<String, PathBuf>,
}

pub struct PluginRegistry {
    plugins_dir: PathBuf,
    r_image_getter: Arc<dyn Fn() -> String + Send + Sync>,
    log_fn: Arc<dyn Fn(&str) + Send + Sync>,
    inner: Mutex<RegistryCache>,
}

impl PluginRegistry {
    pub fn new(
        plugins_dir: PathBuf,
        r_image_getter: Arc<dyn Fn() -> String + Send + Sync>,
        log_fn: Arc<dyn Fn(&str) + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            plugins_dir,
            r_image_getter,
            log_fn,
            inner: Mutex::new(RegistryCache {
                root: None,
                last_r_image: String::new(),
                last_sync: None,
                entries: HashMap::new(),
                by_id: HashMap::new(),
                config_path_cache: HashMap::new(),
            }),
        })
    }

    fn is_entry_fresh(
        ppath: &Path,
        cached: Option<&CachedPluginEntry>,
        config_sig: &FileSig,
        r_image: &str,
    ) -> bool {
        let Some(c) = cached else {
            return false;
        };
        if &c.config_sig != config_sig || c.r_image != r_image {
            return false;
        }
        let Some(obj) = c.cfg.as_object() else {
            return false;
        };
        plugin_install_sig(ppath, obj, c.resolved_binary.as_deref()) == c.install_sig
    }

    fn load_single_entry(
        ppath: &Path,
        cpath: &Path,
        config_sig: FileSig,
        r_image: &str,
    ) -> Result<CachedPluginEntry, String> {
        let mut cfg = load_json_file(cpath)?;
        let obj = cfg
            .as_object_mut()
            .ok_or_else(|| "config.json must be a JSON object".to_string())?;
        let plugin_id = obj
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "missing plugin id".to_string())?
            .to_string();

        obj.insert("plugin_dir".into(), Value::String(ppath.to_string_lossy().into_owned()));
        let ptype = obj
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if ptype.starts_with('r') {
            let configured = obj.get("docker_image").cloned().unwrap_or(Value::Null);
            obj.insert("configured_docker_image".into(), configured);
            obj.insert("docker_image".into(), Value::String(r_image.to_string()));
        }

        let mut resolved_binary: Option<PathBuf> = None;
        if obj
            .get("local_binary")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            let bname = obj
                .get("binary_name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let (full, rel) = find_binary_path(ppath, bname);
            obj.insert("is_installed".into(), Value::Bool(full.is_some()));
            if let Some(ref r) = rel {
                obj.insert("binary_subdir".into(), Value::String(r.clone()));
            }
            resolved_binary = full;
        } else if obj.get("run_mode").and_then(|v| v.as_str()) == Some("native_gui") {
            let installed = if obj
                .get("java_app")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                let main_jar = obj.get("main_jar").and_then(|v| v.as_str()).unwrap_or("");
                ppath.join("bin").join(main_jar).is_file()
            } else {
                let launch = obj
                    .get("launch_command")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !launch.is_empty() {
                    let lp = if Path::new(launch).is_absolute() {
                        PathBuf::from(launch)
                    } else {
                        let wd = obj
                            .get("working_dir")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        ppath.join(wd).join(launch)
                    };
                    lp.is_file()
                } else {
                    true
                }
            };
            obj.insert("is_installed".into(), Value::Bool(installed));
        } else if obj.get("run_mode").and_then(|v| v.as_str()) == Some("native_java_cli") {
            let main_jar = obj.get("main_jar").and_then(|v| v.as_str()).unwrap_or("");
            obj.insert(
                "is_installed".into(),
                Value::Bool(ppath.join("bin").join(main_jar).is_file()),
            );
        } else if obj.get("run_mode").and_then(|v| v.as_str()) == Some("webapp") {
            let entry = obj
                .get("webapp_entry")
                .and_then(|v| v.as_str())
                .unwrap_or("index.html");
            obj.insert("is_installed".into(), Value::Bool(ppath.join(entry).is_file()));
        } else {
            obj.insert("is_installed".into(), Value::Bool(true));
        }

        if !obj.contains_key("category") {
            obj.insert("category".into(), Value::String("默认分类".to_string()));
        }

        let install_sig = plugin_install_sig(ppath, obj, resolved_binary.as_deref());
        Ok(CachedPluginEntry {
            plugin_id,
            config_sig,
            r_image: r_image.to_string(),
            install_sig,
            resolved_binary,
            cfg,
        })
    }

    fn sync_locked(&self, cache: &mut RegistryCache) {
        let r_image = (self.r_image_getter)();
        let abs_root = fs::canonicalize(&self.plugins_dir).unwrap_or_else(|_| self.plugins_dir.clone());
        if cache.root.as_ref() == Some(&abs_root)
            && cache.last_r_image == r_image
            && cache
                .last_sync
                .map(|t| t.elapsed() < REGISTRY_SYNC_DEBOUNCE)
                .unwrap_or(false)
        {
            return;
        }
        if cache.root.as_ref() != Some(&abs_root) {
            cache.entries.clear();
            cache.by_id.clear();
            cache.root = Some(abs_root);
        }

        if !self.plugins_dir.is_dir() {
            cache.entries.clear();
            cache.by_id.clear();
            cache.last_r_image = r_image;
            cache.last_sync = Some(Instant::now());
            return;
        }

        let mut search_dirs = vec![self.plugins_dir.clone()];
        for subcat in ["linux", "r"] {
            let subdir = self.plugins_dir.join(subcat);
            if subdir.is_dir() {
                search_dirs.push(subdir);
            }
        }

        let mut seen_cpaths = std::collections::HashSet::new();
        let mut by_id = HashMap::new();

        for search_dir in search_dirs {
            let Ok(rd) = fs::read_dir(&search_dir) else {
                continue;
            };
            for entry in rd.flatten() {
                let ppath = entry.path();
                if search_dir == self.plugins_dir {
                    let name = entry.file_name();
                    let name_s = name.to_string_lossy();
                    if name_s == "linux" || name_s == "r" {
                        continue;
                    }
                }
                if !ppath.is_dir() {
                    continue;
                }
                let cpath = ppath.join("config.json");
                let Some(config_sig) = stat_sig(&cpath) else {
                    continue;
                };
                if !config_sig.is_file {
                    continue;
                }
                seen_cpaths.insert(cpath.clone());
                let fresh = Self::is_entry_fresh(
                    &ppath,
                    cache.entries.get(&cpath),
                    &config_sig,
                    &r_image,
                );
                if !fresh {
                    match Self::load_single_entry(&ppath, &cpath, config_sig, &r_image) {
                        Ok(loaded) => {
                            cache.entries.insert(cpath.clone(), loaded);
                        }
                        Err(e) => {
                            cache.entries.remove(&cpath);
                            (self.log_fn)(&format!(
                                "[WARN] Skip invalid plugin config: {} ({})",
                                cpath.display(),
                                e
                            ));
                            continue;
                        }
                    }
                }
                if let Some(ent) = cache.entries.get(&cpath) {
                    by_id.insert(ent.plugin_id.clone(), cpath);
                }
            }
        }

        cache.entries.retain(|k, _| seen_cpaths.contains(k));
        cache.by_id = by_id;
        cache.last_r_image = r_image;
        cache.last_sync = Some(Instant::now());
    }

    pub fn load_all_plugins(&self) -> HashMap<String, Value> {
        let mut cache = self.inner.lock().unwrap();
        self.sync_locked(&mut cache);
        let mut out = HashMap::new();
        for (pid, cpath) in &cache.by_id {
            if let Some(ent) = cache.entries.get(cpath) {
                out.insert(pid.clone(), ent.cfg.clone());
            }
        }
        out
    }

    pub fn get_plugin_config(&self, plugin_id: &str) -> Option<Value> {
        if plugin_id.is_empty() {
            return None;
        }
        let mut cache = self.inner.lock().unwrap();
        let r_image = (self.r_image_getter)();
        let abs_root = fs::canonicalize(&self.plugins_dir).unwrap_or_else(|_| self.plugins_dir.clone());
        if cache.root.as_ref() != Some(&abs_root) {
            cache.entries.clear();
            cache.by_id.clear();
            cache.root = Some(abs_root);
        }

        if let Some(cpath) = cache.by_id.get(plugin_id).cloned() {
            let ppath = cpath.parent().unwrap_or(&self.plugins_dir).to_path_buf();
            if let Some(config_sig) = stat_sig(&cpath).filter(|s| s.is_file) {
                if Self::is_entry_fresh(&ppath, cache.entries.get(&cpath), &config_sig, &r_image) {
                    return cache.entries.get(&cpath).map(|e| e.cfg.clone());
                }
                if let Ok(loaded) = Self::load_single_entry(&ppath, &cpath, config_sig, &r_image) {
                    let matched = loaded.plugin_id == plugin_id;
                    let cfg = loaded.cfg.clone();
                    cache.entries.insert(cpath, loaded);
                    if matched {
                        return Some(cfg);
                    }
                }
            }
        }

        self.sync_locked(&mut cache);
        cache
            .by_id
            .get(plugin_id)
            .and_then(|cp| cache.entries.get(cp))
            .map(|e| e.cfg.clone())
    }

    pub fn invalidate_plugin_cache(&self) {
        let mut cache = self.inner.lock().unwrap();
        cache.entries.clear();
        cache.by_id.clear();
        cache.root = None;
        cache.last_r_image.clear();
        cache.last_sync = None;
        cache.config_path_cache.clear();
    }

    pub fn find_config_by_id(&self, target_id: &str) -> Option<PathBuf> {
        if target_id.is_empty() {
            return None;
        }
        let mut cache = self.inner.lock().unwrap();
        if let Some(cached) = cache.config_path_cache.get(target_id) {
            if cached.exists() {
                return Some(cached.clone());
            }
            cache.config_path_cache.remove(target_id);
        }

        for subcat in ["", "linux", "r"] {
            let p = if subcat.is_empty() {
                self.plugins_dir.join(target_id).join("config.json")
            } else {
                self.plugins_dir
                    .join(subcat)
                    .join(target_id)
                    .join("config.json")
            };
            if p.exists() {
                cache.config_path_cache.insert(target_id.to_string(), p.clone());
                return Some(p);
            }
        }

        if !self.plugins_dir.is_dir() {
            return None;
        }

        let mut search_dirs = vec![self.plugins_dir.clone()];
        for subcat in ["linux", "r"] {
            let subdir = self.plugins_dir.join(subcat);
            if subdir.is_dir() {
                search_dirs.push(subdir);
            }
        }
        for search_dir in search_dirs {
            let Ok(rd) = fs::read_dir(&search_dir) else {
                continue;
            };
            for entry in rd.flatten() {
                if search_dir == self.plugins_dir {
                    let nm = entry.file_name();
                    if nm == "linux" || nm == "r" {
                        continue;
                    }
                }
                let cpath = entry.path().join("config.json");
                if cpath.exists() {
                    if let Ok(cfg) = load_json_file(&cpath) {
                        if cfg.get("id").and_then(|v| v.as_str()) == Some(target_id) {
                            cache
                                .config_path_cache
                                .insert(target_id.to_string(), cpath.clone());
                            return Some(cpath);
                        }
                    }
                }
            }
        }
        None
    }
}

fn display_label(val: Option<&Value>) -> String {
    match val {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(map)) => map
            .get("en")
            .or_else(|| map.get("zh"))
            .or_else(|| map.values().next())
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        Some(other) => other.to_string(),
        None => String::new(),
    }
}

pub async fn get_plugins(State(state): State<Arc<AppState>>) -> Response {
    let reg = Arc::clone(&state.plugin_registry);
    let plugins = tokio::task::spawn_blocking(move || {
        let mut list: Vec<Value> = reg.load_all_plugins().into_values().collect();
        list.sort_by(|a, b| {
            let ca = display_label(a.get("category"));
            let cb = display_label(b.get("category"));
            let na = get_plugin_name(a, "en");
            let nb = get_plugin_name(b, "en");
            ca.cmp(&cb).then_with(|| na.cmp(&nb))
        });
        list
    })
    .await
    .unwrap_or_default();
    Json(json!({ "status": "success", "plugins": plugins })).into_response()
}

pub async fn update_plugin_category(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let Some(plugin_id) = data.get("pluginId").and_then(|v| v.as_str()) else {
        return Json(json!({ "status": "error", "message": "pluginId required" })).into_response();
    };
    let Some(target_path) = state.plugin_registry.find_config_by_id(plugin_id) else {
        return Json(json!({
            "status": "error",
            "message": "无法找到该插件的配置文件 (ID不匹配)"
        }))
        .into_response();
    };

    let Ok(mut cfg) = load_json_file(&target_path) else {
        return Json(json!({ "status": "error", "message": "Failed to read config.json" }))
            .into_response();
    };
    let Some(obj) = cfg.as_object_mut() else {
        return Json(json!({ "status": "error", "message": "Invalid config.json" })).into_response();
    };

    let mut raw_cat = data
        .get("category")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if raw_cat.is_empty() {
        raw_cat = "默认分类".to_string();
    }
    let action = data
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("add");

    let current = obj.get("category").cloned().unwrap_or(Value::String(String::new()));
    let cat_label = |c: &Value| -> String {
        if let Some(m) = c.as_object() {
            m.get("en")
                .or_else(|| m.get("zh"))
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .unwrap_or_else(|| c.to_string())
        } else if let Some(s) = c.as_str() {
            s.to_string()
        } else {
            c.to_string()
        }
    };

    match action {
        "add" => {
            let mut cats = match &current {
                Value::Array(arr) => arr.clone(),
                Value::String(s) if !s.is_empty() => vec![Value::String(s.clone())],
                Value::Object(_) => vec![current.clone()],
                _ => Vec::new(),
            };
            if !cats.iter().any(|c| cat_label(c) == raw_cat) {
                cats.push(Value::String(raw_cat.clone()));
            }
            let new_val = if cats.len() > 1 {
                Value::Array(cats)
            } else {
                cats.into_iter().next().unwrap_or(Value::String(raw_cat))
            };
            obj.insert("category".into(), new_val);
        }
        "remove" => {
            if let Some(arr) = current.as_array() {
                let cats: Vec<Value> = arr
                    .iter()
                    .filter(|c| cat_label(c) != raw_cat)
                    .cloned()
                    .collect();
                let new_val = match cats.len() {
                    0 => Value::String("默认分类".to_string()),
                    1 => cats.into_iter().next().unwrap(),
                    _ => Value::Array(cats),
                };
                obj.insert("category".into(), new_val);
            } else if cat_label(&current) == raw_cat {
                obj.insert("category".into(), Value::String("默认分类".to_string()));
            }
        }
        "move" => {
            if let Some(nc) = data.get("category") {
                if !nc.is_null() && nc != &Value::String(String::new()) {
                    obj.insert("category".into(), nc.clone());
                } else {
                    obj.insert("category".into(), Value::String(raw_cat));
                }
            }
        }
        "rename" => {
            if let Some(new_cat) = data.get("newCategory") {
                if !new_cat.is_null() {
                    if let Some(arr) = current.as_array() {
                        let old_label = data
                            .get("oldLabel")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let cats: Vec<Value> = arr
                            .iter()
                            .map(|c| {
                                if cat_label(c) == old_label {
                                    new_cat.clone()
                                } else {
                                    c.clone()
                                }
                            })
                            .collect();
                        let new_val = if cats.len() > 1 {
                            Value::Array(cats)
                        } else {
                            cats.into_iter().next().unwrap_or_else(|| new_cat.clone())
                        };
                        obj.insert("category".into(), new_val);
                    } else {
                        obj.insert("category".into(), new_cat.clone());
                    }
                }
            }
        }
        _ => {
            obj.insert("category".into(), Value::String(raw_cat));
        }
    }

    match serde_json::to_string_pretty(&cfg) {
        Ok(serialized) => {
            if let Err(e) = fs::write(&target_path, serialized.as_bytes()) {
                return Json(json!({ "status": "error", "message": e.to_string() })).into_response();
            }
            state.plugin_registry.invalidate_plugin_cache();
            Json(json!({ "status": "success" })).into_response()
        }
        Err(e) => Json(json!({ "status": "error", "message": e.to_string() })).into_response(),
    }
}
