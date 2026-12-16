use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::Path;
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;

use regex::Regex;
use uuid::Uuid;

static RE_SYSTEM_LOG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^PrimiGenius\.\d{4}-\d{2}-\d{2}(?:_\d{2}-\d{2}-\d{2})?\.log$").unwrap()
});

const TEXT_EXTS: &[&str] = &[
    ".txt", ".csv", ".tsv", ".tab", ".count", ".log", ".summary", ".counts", ".matrix", ".results",
    ".table", ".out", ".xls",
];

const SKIP_EXTS: &[&str] = &[
    ".bam", ".bai", ".gz", ".zip", ".tar", ".rar", ".7z", ".ht2", ".fa", ".fasta", ".fq",
    ".fastq", ".sam", ".bed", ".gtf", ".gff", ".png", ".jpg", ".pdf", ".svg",
];

const MAX_FULL_SCAN_BYTES: u64 = 64 * 1024 * 1024;
const LARGE_FILE_HEAD_PROBE_BYTES: usize = 2 * 1024 * 1024;
const STREAM_CHUNK_CHARS: usize = 1024 * 1024;

pub fn snapshot_output_dir(out_dir: &Path) -> HashMap<String, (u128, u64)> {
    let mut snapshot = HashMap::new();
    if !out_dir.is_dir() {
        return snapshot;
    }
    if let Ok(entries) = fs::read_dir(out_dir) {
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_file() {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            snapshot.insert(
                entry.file_name().to_string_lossy().into_owned(),
                (mtime_ns, meta.len()),
            );
        }
    }
    snapshot
}

pub fn build_mount_path_regex(volumes: &[String]) -> (Regex, usize) {
    let mut mount_prefixes: HashSet<String> = HashSet::new();
    mount_prefixes.insert(r"/data/mnt_\d+/".to_string());
    mount_prefixes.insert(r"/workspace/".to_string());
    let mut literal_lengths = vec![32usize];

    for bp in volumes {
        let clean = bp.trim().trim_end_matches('/');
        if clean.is_empty() {
            continue;
        }
        mount_prefixes.insert(format!("{}/", regex::escape(clean)));
        literal_lengths.push(clean.len() + 1);
    }

    let mut ordered: Vec<String> = mount_prefixes.into_iter().collect();
    ordered.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    let re = Regex::new(&ordered.join("|")).unwrap();
    let max_overlap = literal_lengths.into_iter().max().unwrap_or(32);
    (re, max_overlap)
}

fn file_contains_mount_path(fpath: &Path, file_size: u64, re: &Regex, overlap: usize) -> std::io::Result<bool> {
    if file_size == 0 {
        return Ok(false);
    }
    let mut file = File::open(fpath)?;
    if file_size > MAX_FULL_SCAN_BYTES {
        let to_read = (file_size as usize).min(LARGE_FILE_HEAD_PROBE_BYTES);
        let mut buf = vec![0u8; to_read];
        let n = file.read(&mut buf)?;
        let text = String::from_utf8_lossy(&buf[..n]);
        return Ok(re.is_match(&text));
    }

    let mut reader = BufReader::with_capacity(STREAM_CHUNK_CHARS, file);
    let mut tail = String::new();
    let mut buf = vec![0u8; STREAM_CHUNK_CHARS];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        let chunk = String::from_utf8_lossy(&buf[..n]);
        let mut window = String::with_capacity(tail.len() + chunk.len());
        window.push_str(&tail);
        window.push_str(&chunk);
        if re.is_match(&window) {
            return Ok(true);
        }
        tail.clear();
        if overlap > 0 {
            let char_count = window.chars().count();
            let skip = char_count.saturating_sub(overlap);
            if let Some((idx, _)) = window.char_indices().nth(skip) {
                tail.push_str(&window[idx..]);
            }
        }
    }
    Ok(false)
}

fn strip_file_streaming_atomic(fpath: &Path, re: &Regex) -> std::io::Result<()> {
    let parent = fpath.parent().unwrap_or_else(|| Path::new("."));
    let base = fpath
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("output");
    let uid = Uuid::new_v4().simple().to_string();
    let tmp_path = parent.join(format!(".{}.pgtmp.{}", base, &uid[..8]));

    let res = (|| -> std::io::Result<()> {
        {
            let rf = File::open(fpath)?;
            let wf = File::create(&tmp_path)?;
            let mut reader = BufReader::new(rf);
            let mut writer = BufWriter::new(wf);
            let mut buf = Vec::with_capacity(8192);
            loop {
                buf.clear();
                let n = reader.read_until(b'\n', &mut buf)?;
                if n == 0 {
                    break;
                }
                let line = String::from_utf8_lossy(&buf);
                let replaced = re.replace_all(&line, "");
                writer.write_all(replaced.as_bytes())?;
            }
            writer.flush()?;
        }
        fs::rename(&tmp_path, fpath)?;
        Ok(())
    })();

    if tmp_path.exists() {
        let _ = fs::remove_file(&tmp_path);
    }
    res
}

pub fn strip_mount_paths_in_outputs(
    host_out_dir: &Path,
    volumes: &[String],
    pre_snapshot: Option<&HashMap<String, (u128, u64)>>,
    log_fn: Option<&dyn Fn(&str)>,
) -> Vec<String> {
    if !host_out_dir.is_dir() {
        return Vec::new();
    }
    let system_log_re = &*RE_SYSTEM_LOG;
    let (path_strip_re, overlap) = build_mount_path_regex(volumes);
    let mut cleaned_files = Vec::new();

    let entries = match fs::read_dir(host_out_dir) {
        Ok(it) => it,
        Err(e) => {
            if let Some(log) = log_fn {
                log(&format!("[WARN] Post-processing path cleanup failed: {}", e));
            }
            return cleaned_files;
        }
    };

    for entry in entries.flatten() {
        let fname = entry.file_name().to_string_lossy().into_owned();
        if fname.contains(".pgtmp.")
            || fname.ends_with(".primigenius.log")
            || system_log_re.is_match(&fname)
        {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let fext = Path::new(&fname)
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| format!(".{}", s.to_ascii_lowercase()))
            .unwrap_or_default();
        if SKIP_EXTS.contains(&fext.as_str()) || !TEXT_EXTS.contains(&fext.as_str()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let sig = (mtime_ns, meta.len());
        if let Some(snap) = pre_snapshot {
            if snap.get(&fname) == Some(&sig) {
                continue;
            }
        }
        let fpath = entry.path();
        match file_contains_mount_path(&fpath, meta.len(), &path_strip_re, overlap) {
            Ok(true) => {
                if let Err(err) = strip_file_streaming_atomic(&fpath, &path_strip_re) {
                    if let Some(log) = log_fn {
                        log(&format!("[WARN] Path stripping failed for {}: {}", fname, err));
                    }
                } else {
                    cleaned_files.push(fname.clone());
                    if let Some(log) = log_fn {
                        log(&format!("[SYSTEM] Stripped Docker mount paths from: {}", fname));
                    }
                }
            }
            Ok(false) => {}
            Err(err) => {
                if let Some(log) = log_fn {
                    log(&format!("[WARN] Path stripping failed for {}: {}", fname, err));
                }
            }
        }
    }

    cleaned_files
}
