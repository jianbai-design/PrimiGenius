use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use uuid::Uuid;
use zip::ZipArchive;

pub const DEFAULT_JAVA_VERSION: &str = "8";

#[derive(Clone, Debug)]
pub struct RuntimeSpec {
    pub label: String,
    pub dir: PathBuf,
    pub zip_names: Vec<String>,
}

pub struct JavaRuntimeManager {
    pub app_install_dir: PathBuf,
    pub base_dir: PathBuf,
    pub is_frozen: bool,
    pub java_dir: PathBuf,
    pub java_jre_dir: PathBuf,
    pub java_exe: PathBuf,
    pub java_javaw_exe: PathBuf,
    pub runtimes: HashMap<String, RuntimeSpec>,
    ready: Mutex<HashMap<String, bool>>,
    log_fn: Arc<dyn Fn(&str) + Send + Sync>,
}

impl JavaRuntimeManager {
    pub fn new(
        app_install_dir: PathBuf,
        base_dir: PathBuf,
        is_frozen: bool,
        log_fn: Arc<dyn Fn(&str) + Send + Sync>,
    ) -> Arc<Self> {
        let java_dir = app_install_dir.join("java");
        let java_jre_dir = java_dir.join("jre");
        let java_exe = java_jre_dir.join("bin").join("java.exe");
        let java_javaw_exe = java_jre_dir.join("bin").join("javaw.exe");

        let mut runtimes = HashMap::new();
        runtimes.insert(
            "8".to_string(),
            RuntimeSpec {
                label: "JRE 8".to_string(),
                dir: java_jre_dir.clone(),
                zip_names: vec!["jre8.zip".to_string()],
            },
        );

        Arc::new(Self {
            app_install_dir,
            base_dir,
            is_frozen,
            java_dir,
            java_jre_dir,
            java_exe,
            java_javaw_exe,
            runtimes,
            ready: Mutex::new(HashMap::new()),
            log_fn,
        })
    }

    pub fn normalize_version(&self, version: Option<&str>) -> String {
        let raw = version.unwrap_or("").trim().to_ascii_lowercase();
        if raw.is_empty()
            || matches!(
                raw.as_str(),
                "default" | "legacy" | "java8" | "jre8" | "jdk8" | "8" | "1.8"
            )
        {
            return DEFAULT_JAVA_VERSION.to_string();
        }
        let mut digits = String::new();
        for ch in raw.chars() {
            if ch.is_ascii_digit() {
                digits.push(ch);
            } else if !digits.is_empty() {
                break;
            }
        }
        if !digits.is_empty() && self.runtimes.contains_key(&digits) {
            return digits;
        }
        DEFAULT_JAVA_VERSION.to_string()
    }

    pub fn runtime_spec(&self, version: Option<&str>) -> (String, RuntimeSpec) {
        let v = self.normalize_version(version);
        let spec = self
            .runtimes
            .get(&v)
            .cloned()
            .unwrap_or_else(|| self.runtimes.get(DEFAULT_JAVA_VERSION).unwrap().clone());
        (v, spec)
    }

    pub fn java_home_path(&self, version: Option<&str>) -> PathBuf {
        self.runtime_spec(version).1.dir
    }

    pub fn java_exe_path(&self, version: Option<&str>, gui: bool) -> PathBuf {
        let home = self.java_home_path(version);
        let exe_name = if gui { "javaw.exe" } else { "java.exe" };
        home.join("bin").join(exe_name)
    }

    pub fn find_embedded_jre_zip(&self, version: Option<&str>) -> Option<PathBuf> {
        let (_v, spec) = self.runtime_spec(version);
        let mut base_dirs = Vec::new();
        if self.is_frozen {
            base_dirs.push(self.app_install_dir.join("resources"));
            if let Some(p) = self.base_dir.parent() {
                base_dirs.push(p.to_path_buf());
            }
            base_dirs.push(self.app_install_dir.clone());
        } else {
            base_dirs.push(self.app_install_dir.join("build"));
            base_dirs.push(self.app_install_dir.clone());
        }
        for base in base_dirs {
            for zname in &spec.zip_names {
                let p = base.join(zname);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
        None
    }

    pub fn find_extracted_java_home(root_dir: &Path) -> Option<PathBuf> {
        if root_dir.join("bin").join("java.exe").is_file() {
            return Some(root_dir.to_path_buf());
        }
        if let Ok(rd) = fs::read_dir(root_dir) {
            for entry in rd.flatten() {
                let item_path = entry.path();
                if item_path.is_dir() && item_path.join("bin").join("java.exe").is_file() {
                    return Some(item_path);
                }
            }
        }
        None
    }

    pub fn ensure_environment(&self, version: Option<&str>) -> bool {
        let (ver, spec) = self.runtime_spec(version);
        let target_dir = spec.dir.clone();
        let target_java = self.java_exe_path(Some(&ver), false);

        {
            let mut ready = self.ready.lock().unwrap();
            let entry = ready.entry(ver.clone()).or_insert_with(|| target_java.is_file());
            if *entry && target_java.is_file() {
                return true;
            }
            *entry = false;
        }

        let Some(zip_path) = self.find_embedded_jre_zip(Some(&ver)) else {
            (self.log_fn)(&format!(
                "[ERROR] Embedded {} zip not found. Cannot setup Java environment offline.",
                spec.label
            ));
            return false;
        };

        let _ = fs::create_dir_all(&self.java_dir);
        let extract_dir = self.java_dir.join(format!(
            ".extract-{}-{}",
            ver,
            &Uuid::new_v4().simple().to_string()[..8]
        ));

        let res: Result<(), String> = (|| {
            if extract_dir.is_dir() {
                let _ = fs::remove_dir_all(&extract_dir);
            }
            fs::create_dir_all(&extract_dir).map_err(|e| e.to_string())?;
            let f = File::open(&zip_path).map_err(|e| e.to_string())?;
            let mut archive = ZipArchive::new(f).map_err(|e| e.to_string())?;
            for i in 0..archive.len() {
                let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
                let Some(rel) = entry.enclosed_name() else {
                    continue;
                };
                let out_path = extract_dir.join(rel);
                if entry.is_dir() {
                    fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
                } else {
                    if let Some(parent) = out_path.parent() {
                        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    let mut out_f = File::create(&out_path).map_err(|e| e.to_string())?;
                    io::copy(&mut entry, &mut out_f).map_err(|e| e.to_string())?;
                }
            }
            let extracted_home = Self::find_extracted_java_home(&extract_dir)
                .ok_or_else(|| format!("java.exe not found in {}", zip_path.display()))?;
            if target_dir.is_dir() {
                fs::remove_dir_all(&target_dir).map_err(|e| e.to_string())?;
            }
            if let Err(_e) = fs::rename(&extracted_home, &target_dir) {
                copy_dir_all(&extracted_home, &target_dir).map_err(|e| e.to_string())?;
            }
            Ok(())
        })();

        let _ = fs::remove_dir_all(&extract_dir);
        match res {
            Ok(()) => {
                let ok = target_java.is_file();
                self.ready.lock().unwrap().insert(ver, ok);
                if !ok {
                    (self.log_fn)(&format!(
                        "[ERROR] Java exe not found after extraction: {}",
                        target_java.display()
                    ));
                }
                ok
            }
            Err(e) => {
                (self.log_fn)(&format!(
                    "[ERROR] Failed to setup {} environment: {}",
                    spec.label, e
                ));
                false
            }
        }
    }

    pub fn get_java_home(&self, version: Option<&str>) -> Option<PathBuf> {
        let home = self.java_home_path(version);
        if home.is_dir() {
            Some(home)
        } else {
            None
        }
    }

    pub fn get_java_exe(&self, gui: bool, version: Option<&str>) -> Option<PathBuf> {
        if gui {
            let javaw = self.java_exe_path(version, true);
            if javaw.is_file() {
                return Some(javaw);
            }
        }
        let java = self.java_exe_path(version, false);
        if java.is_file() {
            Some(java)
        } else {
            None
        }
    }

    pub fn get_plugin_java_version(&self, cfg: &Value) -> String {
        for key in [
            "java_version",
            "java_runtime",
            "required_java",
            "required_java_version",
        ] {
            if let Some(v) = cfg.get(key).and_then(Value::as_str) {
                if !v.trim().is_empty() {
                    return self.normalize_version(Some(v));
                }
            }
        }
        DEFAULT_JAVA_VERSION.to_string()
    }
}

fn copy_dir_all(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let to = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &to)?;
        } else {
            fs::copy(entry.path(), to)?;
        }
    }
    Ok(())
}

#[cfg(windows)]
fn get_windows_known_folder(csidl: i32) -> Option<PathBuf> {
    use windows_sys::Win32::UI::Shell::SHGetFolderPathW;
    let mut buf = [0u16; 1024];
    let hr = unsafe { SHGetFolderPathW(std::ptr::null_mut(), csidl, std::ptr::null_mut(), 0, buf.as_mut_ptr()) };
    if hr == 0 {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let s = String::from_utf16_lossy(&buf[..len]);
        if !s.is_empty() {
            return Some(PathBuf::from(s));
        }
    }
    None
}

#[cfg(not(windows))]
fn get_windows_known_folder(_csidl: i32) -> Option<PathBuf> {
    None
}

fn looks_like_app_internal_home(path: &Path, app_install_dir: &Path) -> bool {
    let p_norm = path.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    let app_norm = app_install_dir.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    p_norm == app_norm || p_norm.starts_with(&(app_norm + "\\"))
}

/// Return a real Windows profile directory for native Swing apps so Java 8's file chooser
/// does not crash when podman-config hijacks HOME/USERPROFILE.
pub fn resolve_windows_gui_home(app_install_dir: &Path) -> PathBuf {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let mut desktop_parents: HashSet<String> = HashSet::new();

    if let Some(desktop_dir) = get_windows_known_folder(16) {
        if desktop_dir.is_dir() {
            if let Some(parent) = desktop_dir.parent() {
                desktop_parents.insert(parent.to_string_lossy().to_ascii_lowercase());
                candidates.push(parent.to_path_buf());
            }
        }
    }

    let users_root = Path::new(r"C:\Users");
    if users_root.is_dir() {
        if let Ok(rd) = fs::read_dir(users_root) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if matches!(
                    name.to_ascii_lowercase().as_str(),
                    "all users" | "default" | "default user" | "public"
                ) {
                    continue;
                }
                let p = entry.path();
                if p.is_dir() {
                    candidates.push(p);
                }
            }
        }
    }

    for key in ["USERPROFILE", "HOME"] {
        if let Ok(val) = std::env::var(key) {
            if !val.trim().is_empty() {
                candidates.push(PathBuf::from(val));
            }
        }
    }
    if let (Ok(hd), Ok(hp)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
        let joined = format!("{}{}", hd, hp);
        if !joined.trim().is_empty() {
            candidates.push(PathBuf::from(joined));
        }
    }

    for cand in candidates {
        if !cand.is_dir() || looks_like_app_internal_home(&cand, app_install_dir) {
            continue;
        }
        let desktop_ok = cand.join("Desktop").is_dir()
            || desktop_parents.contains(&cand.to_string_lossy().to_ascii_lowercase());
        if desktop_ok {
            return cand;
        }
    }

    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(r"C:\Users\Public"))
}
