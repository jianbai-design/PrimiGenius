use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::Read;
use std::path::Path;

use memchr::memchr;
use serde::Serialize;
use sha1::{Digest as Sha1Digest, Sha1};
use sha2::Sha256;

const CHUNK_SIZE: usize = 128 * 1024;
const MAX_GIT_FILE: u64 = 100 * 1024 * 1024;
const IGNORED: &[&str] = &[".git", "__pycache__", ".cache", ".venv"];

#[derive(Serialize)]
pub struct ChunkInfo {
    pub sha: String,
    pub sha256: String,
    pub offset: usize,
    pub size: usize,
    #[serde(rename = "startLine")]
    pub start_line: usize,
    #[serde(rename = "continuedLine")]
    pub continued_line: bool,
}

#[derive(Serialize)]
pub struct SourceFileIndex {
    pub sha: String,
    pub sha256: String,
    pub size: u64,
    pub mode: String,
    pub chunks: Vec<ChunkInfo>,
}

#[derive(Serialize)]
pub struct SourceIndex {
    pub schema: u32,
    pub files: BTreeMap<String, SourceFileIndex>,
    pub omitted: BTreeMap<String, String>,
}

pub fn blob_sha(raw: &[u8]) -> String {
    let mut hasher = Sha1::new();
    hasher.update(format!("blob {}\0", raw.len()).as_bytes());
    hasher.update(raw);
    hex::encode(hasher.finalize())
}

fn trailing_incomplete_utf8_len(slice: &[u8]) -> usize {
    let len = slice.len();
    for back in 1..=3.min(len) {
        let idx = len - back;
        let b = slice[idx];
        if (b & 0xC0) != 0x80 {
            let expected = if b < 0x80 {
                1
            } else if (b & 0xE0) == 0xC0 {
                2
            } else if (b & 0xF0) == 0xE0 {
                3
            } else if (b & 0xF8) == 0xF0 {
                4
            } else {
                return 0;
            };
            if back < expected {
                return back;
            }
            return 0;
        }
    }
    0
}

pub fn text_chunks(path: &Path) -> Result<Vec<Vec<u8>>, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let mut pending: Vec<u8> = Vec::new();
    let mut read_buf = vec![0u8; CHUNK_SIZE];

    loop {
        let max_read = CHUNK_SIZE - pending.len();
        let n = file.read(&mut read_buf[..max_read]).map_err(|e| e.to_string())?;
        let mut raw = std::mem::take(&mut pending);
        raw.extend_from_slice(&read_buf[..n]);
        if raw.is_empty() {
            return Ok(out);
        }
        if memchr(0, &raw).is_some() {
            return Err("binary".to_string());
        }
        let mut cut = raw.len();
        if raw.len() == CHUNK_SIZE {
            if let Some(nl) = memchr::memrchr(b'\n', &raw) {
                if nl >= CHUNK_SIZE / 2 {
                    cut = nl + 1;
                }
            }
            if cut > 0 && raw[cut - 1] == b'\r' {
                cut -= 1;
            }
        }
        if std::str::from_utf8(&raw[..cut]).is_err() {
            let incomplete = trailing_incomplete_utf8_len(&raw[..cut]);
            if incomplete > 0 && cut > incomplete {
                cut -= incomplete;
            }
            if std::str::from_utf8(&raw[..cut]).is_err() {
                return Err("invalid UTF-8".to_string());
            }
        }
        if cut == 0 {
            return Err("invalid UTF-8".to_string());
        }
        pending = raw[cut..].to_vec();
        out.push(raw[..cut].to_vec());
    }
}

pub fn source_index(
    directory: &Path,
    modes: Option<&HashMap<String, String>>,
) -> Result<SourceIndex, String> {
    let mut all_files = Vec::new();
    collect_files_sorted(directory, directory, &mut all_files)?;
    all_files.sort();

    let mut files = BTreeMap::new();
    let mut omitted = BTreeMap::new();

    for abs_path in all_files {
        let Ok(rel) = abs_path.strip_prefix(directory) else {
            continue;
        };
        let name = rel.to_string_lossy().replace('\\', "/");
        let is_ignored = rel.components().any(|c| {
            c.as_os_str()
                .to_str()
                .map(|s| IGNORED.contains(&s))
                .unwrap_or(false)
        });
        if is_ignored {
            omitted.insert(name, "cache".to_string());
            continue;
        }

        let size = abs_path.metadata().map(|m| m.len()).unwrap_or(0);
        let chunks_raw = match text_chunks(&abs_path) {
            Ok(c) => c,
            Err(_) => {
                omitted.insert(name, "binary".to_string());
                continue;
            }
        };

        let mut sha256 = Sha256::new();
        let mut git = Sha1::new();
        git.update(format!("blob {}\0", size).as_bytes());
        let mut chunks = Vec::with_capacity(chunks_raw.len());
        let mut offset = 0usize;
        let mut line = 1usize;
        let mut continued = false;

        for raw in &chunks_raw {
            sha256.update(raw);
            git.update(raw);
            let mut c256 = Sha256::new();
            c256.update(raw);
            chunks.push(ChunkInfo {
                sha: blob_sha(raw),
                sha256: hex::encode(c256.finalize()),
                offset,
                size: raw.len(),
                start_line: line,
                continued_line: continued,
            });
            offset += raw.len();
            line += memchr::memchr_iter(b'\n', raw).count();
            continued = !raw.ends_with(b"\n");
        }

        if offset as u64 != size {
            return Err(format!("源码文件发生变化: {}", name));
        }
        if size >= MAX_GIT_FILE {
            return Err(format!("文本源码超过 GitHub 单文件大小限制: {}", name));
        }

        let mode = modes
            .and_then(|m| m.get(&name))
            .cloned()
            .unwrap_or_else(|| "100644".to_string());
        files.insert(
            name,
            SourceFileIndex {
                sha: hex::encode(git.finalize()),
                sha256: hex::encode(sha256.finalize()),
                size,
                mode,
                chunks,
            },
        );
    }

    Ok(SourceIndex {
        schema: 1,
        files,
        omitted,
    })
}

fn collect_files_sorted(root: &Path, cur: &Path, out: &mut Vec<std::path::PathBuf>) -> Result<(), String> {
    let rd = std::fs::read_dir(cur).map_err(|e| e.to_string())?;
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_files_sorted(root, &p, out)?;
        } else if p.is_file() {
            out.push(p);
        }
    }
    Ok(())
}
