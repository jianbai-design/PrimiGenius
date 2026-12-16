use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::UNIX_EPOCH;

use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use calamine::{open_workbook_auto, Data, Reader};
use encoding_rs::{Encoding, GB18030, GBK, UTF_16BE, UTF_16LE, UTF_8};
use flate2::read::GzDecoder;
use memchr::{memchr, memchr_iter, memmem, memrchr};
use memmap2::Mmap;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;
use zip::ZipArchive;

use crate::config::{is_subpath, norm_case_string, slash_path, AppState};

const TEXT_BYTES: usize = 256 * 1024;
const TABLE_ROWS: usize = 100;
const PAGE_CHARS: usize = 2 * 1024 * 1024;
const MAX_RECORD_BYTES: usize = 2 * 1024 * 1024;
const MAX_COLUMNS: usize = 16_384;
const MAX_SESSIONS: usize = 16;
const ARCHIVE_PAGE_BYTES: usize = 256 * 1024;
const ARCHIVE_LIST_ROWS: usize = 100;
const ARCHIVE_MAX_ENTRIES: usize = 100_000;
const ARCHIVE_LIST_MAX_BYTES: usize = 8 * 1024 * 1024;
const ARCHIVE_BLOB_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextEnc {
    Utf8,
    Gbk,
    Utf16Le,
    Utf16Be,
}

impl TextEnc {
    fn width(self) -> usize {
        match self {
            TextEnc::Utf16Le | TextEnc::Utf16Be => 2,
            TextEnc::Utf8 | TextEnc::Gbk => 1,
        }
    }

    fn encoding_rs(self) -> &'static Encoding {
        match self {
            TextEnc::Utf8 => UTF_8,
            TextEnc::Gbk => GBK,
            TextEnc::Utf16Le => UTF_16LE,
            TextEnc::Utf16Be => UTF_16BE,
        }
    }
}

#[derive(Clone, Copy)]
struct FileSnapshot {
    size: u64,
    mtime_ns: u128,
}

impl FileSnapshot {
    fn capture(path: &Path) -> Result<Self, String> {
        let meta = fs::metadata(path).map_err(|e| e.to_string())?;
        if !meta.is_file() {
            return Err("Not a regular file / 不是普通文件".to_string());
        }
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        Ok(Self {
            size: meta.len(),
            mtime_ns,
        })
    }

    fn verify_unchanged(&self, path: &Path, archive_msg: bool) -> Result<(), String> {
        let current = Self::capture(path)?;
        if current.size != self.size || current.mtime_ns != self.mtime_ns {
            return Err(if archive_msg {
                "File changed; reopen preview / 文件已变化，请重新打开".to_string()
            } else {
                "文件已变化，请重新打开预览。 / File changed; reopen preview.".to_string()
            });
        }
        Ok(())
    }
}

fn detect_encoding(sample: &[u8]) -> (TextEnc, usize) {
    if sample.len() >= 2 && sample[0] == 0xFF && sample[1] == 0xFE {
        return (TextEnc::Utf16Le, 2);
    }
    if sample.len() >= 2 && sample[0] == 0xFE && sample[1] == 0xFF {
        return (TextEnc::Utf16Be, 2);
    }
    let bom = if sample.len() >= 3 && sample[0] == 0xEF && sample[1] == 0xBB && sample[2] == 0xBF {
        3
    } else {
        0
    };
    let enc = if std::str::from_utf8(sample).is_ok() {
        TextEnc::Utf8
    } else {
        // Check if tail of 8KiB sample was cut mid-UTF-8 char
        let mut valid = false;
        for trim in 1..=3.min(sample.len()) {
            if std::str::from_utf8(&sample[..sample.len() - trim]).is_ok() {
                valid = true;
                break;
            }
        }
        if valid {
            TextEnc::Utf8
        } else {
            TextEnc::Gbk
        }
    };
    (enc, bom)
}

fn decode_exact(bytes: &[u8], enc: TextEnc) -> String {
    let (cow, _, _) = enc.encoding_rs().decode(bytes);
    cow.into_owned()
}

fn count_line_breaks(s: &str) -> usize {
    let b = s.as_bytes();
    let mut count = 0usize;
    let mut i = 0usize;
    while i < b.len() {
        if b[i] == b'\r' {
            count += 1;
            if i + 1 < b.len() && b[i + 1] == b'\n' {
                i += 2;
                continue;
            }
        } else if b[i] == b'\n' {
            count += 1;
        }
        i += 1;
    }
    count
}

struct MappedSource {
    mmap: Option<Mmap>,
    file: File,
    len: usize,
}

impl MappedSource {
    fn open(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| e.to_string())?;
        let meta_len = file.metadata().map_err(|e| e.to_string())?.len();
        let len = meta_len as usize;
        let mmap = if meta_len > 0 {
            unsafe { Mmap::map(&file).ok() }
        } else {
            None
        };
        Ok(Self { mmap, file, len })
    }

    fn as_slice(&self) -> Option<&[u8]> {
        self.mmap.as_deref()
    }

    fn read_window(&mut self, start: usize, max_len: usize) -> Result<Vec<u8>, String> {
        if let Some(m) = &self.mmap {
            if start >= m.len() {
                return Ok(Vec::new());
            }
            let end = (start + max_len).min(m.len());
            return Ok(m[start..end].to_vec());
        }
        if start >= self.len {
            return Ok(Vec::new());
        }
        self.file
            .seek(SeekFrom::Start(start as u64))
            .map_err(|e| e.to_string())?;
        let to_read = max_len.min(self.len - start);
        let mut buf = vec![0u8; to_read];
        let mut read_total = 0usize;
        while read_total < to_read {
            let n = self
                .file
                .read(&mut buf[read_total..])
                .map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            read_total += n;
        }
        buf.truncate(read_total);
        Ok(buf)
    }
}

struct TextState {
    source: MappedSource,
    encoding: TextEnc,
    offsets: Vec<usize>,
    line_offsets: Vec<usize>,
    bytes_read: usize,
}

impl TextState {
    fn open(path: &Path, snap: FileSnapshot) -> Result<Self, String> {
        let mut source = MappedSource::open(path)?;
        let sample_len = 8192.min(snap.size as usize);
        let sample = source.read_window(0, sample_len)?;
        let (encoding, bom) = detect_encoding(&sample);
        Ok(Self {
            source,
            encoding,
            offsets: vec![bom],
            line_offsets: vec![1],
            bytes_read: sample.len(),
        })
    }

    fn page(&mut self, page: usize) -> Result<Value, String> {
        if page >= self.offsets.len() {
            return Err("Page not indexed".to_string());
        }
        let start = self.offsets[page];
        let width = self.encoding.width();
        let file_size = self.source.len;
        let window_owned;
        let buf: &[u8] = if let Some(slice) = self.source.as_slice() {
            if start >= slice.len() {
                &[]
            } else {
                let end = (start + TEXT_BYTES + 4).min(slice.len());
                &slice[start..end]
            }
        } else {
            window_owned = self.source.read_window(start, TEXT_BYTES + 4)?;
            &window_owned
        };
        let count = buf.len();
        self.bytes_read += count;
        let mut end = count.min(TEXT_BYTES);

        if start + end < file_size {
            match self.encoding {
                TextEnc::Utf16Le | TextEnc::Utf16Be => {
                    end -= end % 2;
                    if end >= 2 {
                        let unit = if self.encoding == TextEnc::Utf16Le {
                            u16::from_le_bytes([buf[end - 2], buf[end - 1]])
                        } else {
                            u16::from_be_bytes([buf[end - 2], buf[end - 1]])
                        };
                        if (0xD800..=0xDBFF).contains(&unit) {
                            end -= 2;
                        }
                    }
                }
                TextEnc::Utf8 => {
                    while end > 0 && end < count && (buf[end] & 0xC0) == 0x80 {
                        end -= 1;
                    }
                }
                TextEnc::Gbk => {
                    let mut i = 0usize;
                    while i < end {
                        let next = i + if buf[i] >= 0x81 { 2 } else { 1 };
                        if next > end {
                            end = i;
                            break;
                        }
                        i = next;
                    }
                }
            }
        }

        let mut continued_line = false;
        if start + end < file_size && end > 0 {
            let line_end: Option<usize> = if width == 2 {
                let mut found = None;
                let mut i = end.saturating_sub(2);
                loop {
                    let unit = if self.encoding == TextEnc::Utf16Le {
                        u16::from_le_bytes([buf[i], buf[i + 1]])
                    } else {
                        u16::from_be_bytes([buf[i], buf[i + 1]])
                    };
                    if unit == 10 {
                        found = Some(i + 2);
                        break;
                    }
                    if i < 2 {
                        break;
                    }
                    i -= 2;
                }
                found
            } else {
                memrchr(b'\n', &buf[..end]).map(|pos| pos + 1)
            };

            if let Some(le) = line_end {
                if le >= end / 2 && le > 0 {
                    end = le;
                } else {
                    continued_line = true;
                }
            } else {
                continued_line = true;
            }
        }

        if start + end < file_size && end >= width && end + width <= count {
            let pair = decode_exact(&buf[end - width..end + width], self.encoding);
            if pair == "\r\n" {
                end -= width;
            }
        }

        let next_off = start + end;
        if page + 1 < self.offsets.len() {
            self.offsets[page + 1] = next_off;
        } else {
            self.offsets.push(next_off);
        }

        let text_val = decode_exact(&buf[..end], self.encoding);
        let next_line = self.line_offsets[page] + count_line_breaks(&text_val);
        if page + 1 < self.line_offsets.len() {
            self.line_offsets[page + 1] = next_line;
        } else {
            self.line_offsets.push(next_line);
        }

        Ok(json!({
            "text": text_val,
            "startLine": self.line_offsets[page],
            "page": page,
            "hasNext": next_off < file_size,
            "continuedLine": continued_line,
            "note": "",
            "bytesRead": self.bytes_read,
        }))
    }

    fn search(
        &self,
        query: &str,
        case_sensitive: bool,
        use_regex: bool,
        max_matches: usize,
    ) -> Result<Value, String> {
        if query.is_empty() {
            return Err("Empty search query".to_string());
        }
        let max_hits = max_matches.clamp(1, 500);
        let data: &[u8] = self
            .source
            .as_slice()
            .unwrap_or(&[]);
        if data.is_empty() || self.encoding != TextEnc::Utf8 {
            return Ok(json!({
                "status": "success",
                "matches": [],
                "truncated": false,
                "totalScannedBytes": data.len(),
            }));
        }

        let mut matches = Vec::new();
        let mut truncated = false;

        if !use_regex && case_sensitive {
            let finder = memmem::Finder::new(query.as_bytes());
            let mut pos = 0usize;
            let mut last_counted = 0usize;
            let mut line_num = 1usize;

            for hit in finder.find_iter(data) {
                if matches.len() >= max_hits {
                    truncated = true;
                    break;
                }
                line_num += memchr_iter(b'\n', &data[last_counted..hit]).count();
                last_counted = hit;

                let line_start = memrchr(b'\n', &data[..hit]).map(|p| p + 1).unwrap_or(0);
                let line_end = memchr(b'\n', &data[hit..])
                    .map(|p| hit + p)
                    .unwrap_or(data.len());
                let snippet_end = line_end.min(line_start + 512);
                let snippet = String::from_utf8_lossy(&data[line_start..snippet_end])
                    .trim_end_matches('\r')
                    .to_string();

                let page_hint = self
                    .offsets
                    .iter()
                    .rposition(|&off| off <= hit)
                    .unwrap_or(0);

                matches.push(json!({
                    "line": line_num,
                    "offset": hit,
                    "preview": snippet,
                    "pageHint": page_hint,
                }));
                let _ = pos;
                pos = hit + 1;
            }
        } else {
            let pat = if use_regex {
                query.to_string()
            } else {
                regex::escape(query)
            };
            let re = RegexBuilder::new(&pat)
                .case_insensitive(!case_sensitive)
                .build()
                .map_err(|e| format!("Invalid search pattern: {}", e))?;

            let mut line_num = 1usize;
            let mut line_start = 0usize;
            for nl in memchr_iter(b'\n', data).chain(std::iter::once(data.len())) {
                let raw_line = &data[line_start..nl];
                let line_cow = String::from_utf8_lossy(raw_line);
                let line_str = line_cow.trim_end_matches('\r');
                if re.is_match(line_str) {
                    if matches.len() >= max_hits {
                        truncated = true;
                        break;
                    }
                    let preview: String = line_str.chars().take(512).collect();
                    let page_hint = self
                        .offsets
                        .iter()
                        .rposition(|&off| off <= line_start)
                        .unwrap_or(0);
                    matches.push(json!({
                        "line": line_num,
                        "offset": line_start,
                        "preview": preview,
                        "pageHint": page_hint,
                    }));
                }
                line_num += 1;
                line_start = nl + 1;
                if line_start > data.len() {
                    break;
                }
            }
        }

        Ok(json!({
            "status": "success",
            "matches": matches,
            "truncated": truncated,
            "totalScannedBytes": data.len(),
        }))
    }
}

struct TableState {
    source: MappedSource,
    encoding: TextEnc,
    delimiter: char,
    header: Option<Vec<String>>,
    offsets: Vec<usize>,
    row_offsets: Vec<usize>,
    bytes_read: usize,
}

impl TableState {
    fn open(path: &Path, snap: FileSnapshot) -> Result<Self, String> {
        let mut source = MappedSource::open(path)?;
        let sample_len = 8192.min(snap.size as usize);
        let sample = source.read_window(0, sample_len)?;
        let (encoding, bom) = detect_encoding(&sample);
        let delimiter = if path
            .extension()
            .and_then(|s| s.to_str())
            .map(|e| e.eq_ignore_ascii_case("csv"))
            .unwrap_or(false)
        {
            ','
        } else {
            '\t'
        };
        Ok(Self {
            source,
            encoding,
            delimiter,
            header: None,
            offsets: vec![bom],
            row_offsets: vec![1],
            bytes_read: sample.len(),
        })
    }

    fn read_record_from(&mut self, mut pos: usize) -> Result<(Option<String>, usize), String> {
        let width = self.encoding.width();
        let file_len = self.source.len;
        let mut record_bytes: Vec<u8> = Vec::with_capacity(256);
        let mut quoted = false;

        loop {
            if pos >= file_len {
                if quoted {
                    return Err("Unclosed quoted field / 引号字段未闭合".to_string());
                }
                if record_bytes.is_empty() {
                    return Ok((None, pos));
                }
                let decoded = decode_exact(&record_bytes, self.encoding);
                let trimmed = decoded
                    .strip_suffix('\n')
                    .unwrap_or(&decoded)
                    .strip_suffix('\r')
                    .unwrap_or_else(|| decoded.strip_suffix('\n').unwrap_or(&decoded))
                    .to_string();
                return Ok((Some(trimmed), pos));
            }

            if width == 1 {
                if let Some(slice) = self.source.as_slice() {
                    let rem = &slice[pos..];
                    // Fast SIMD scan if no quotes seen and we want next delimiter LF or quote
                    let mut i = 0usize;
                    while i < rem.len() {
                        let b = rem[i];
                        if b == b'"' {
                            quoted = !quoted;
                            i += 1;
                        } else if b == b'\n' && !quoted {
                            let seg = &rem[..=i];
                            if record_bytes.len() + seg.len() > MAX_RECORD_BYTES {
                                return Err("A record exceeds the 2 MB preview limit. Please open the original file. / 单条记录超过 2 MB，请打开原文件。".to_string());
                            }
                            record_bytes.extend_from_slice(seg);
                            self.bytes_read += seg.len();
                            pos += seg.len();
                            let decoded = decode_exact(&record_bytes, self.encoding);
                            let s = decoded
                                .strip_suffix('\n')
                                .unwrap_or(&decoded)
                                .strip_suffix('\r')
                                .unwrap_or_else(|| decoded.strip_suffix('\n').unwrap_or(&decoded))
                                .to_string();
                            return Ok((Some(s), pos));
                        } else {
                            if record_bytes.len() + i + 1 > MAX_RECORD_BYTES {
                                return Err("A record exceeds the 2 MB preview limit. Please open the original file. / 单条记录超过 2 MB，请打开原文件。".to_string());
                            }
                            i += 1;
                        }
                    }
                    record_bytes.extend_from_slice(rem);
                    self.bytes_read += rem.len();
                    pos += rem.len();
                    continue;
                }
            }

            // Fallback byte-by-byte / UTF-16
            let chunk = self.source.read_window(pos, 64 * 1024)?;
            if chunk.is_empty() {
                pos = file_len;
                continue;
            }
            self.bytes_read += chunk.len();
            let mut idx = 0usize;
            while idx < chunk.len() {
                let a = chunk[idx];
                idx += 1;
                pos += 1;
                record_bytes.push(a);
                let code: u16 = if width == 2 {
                    if idx >= chunk.len() {
                        let extra = self.source.read_window(pos, 1)?;
                        if extra.is_empty() {
                            return Err("Incomplete UTF-16 character".to_string());
                        }
                        self.bytes_read += 1;
                        pos += 1;
                        let b = extra[0];
                        record_bytes.push(b);
                        if self.encoding == TextEnc::Utf16Le {
                            a as u16 + (b as u16) * 256
                        } else {
                            (a as u16) * 256 + (b as u16)
                        }
                    } else {
                        let b = chunk[idx];
                        idx += 1;
                        pos += 1;
                        record_bytes.push(b);
                        if self.encoding == TextEnc::Utf16Le {
                            a as u16 + (b as u16) * 256
                        } else {
                            (a as u16) * 256 + (b as u16)
                        }
                    }
                } else {
                    a as u16
                };
                if code == 34 {
                    quoted = !quoted;
                }
                if code == 10 && !quoted {
                    let decoded = decode_exact(&record_bytes, self.encoding);
                    let s = decoded
                        .strip_suffix('\n')
                        .unwrap_or(&decoded)
                        .strip_suffix('\r')
                        .unwrap_or_else(|| decoded.strip_suffix('\n').unwrap_or(&decoded))
                        .to_string();
                    return Ok((Some(s), pos));
                }
                if record_bytes.len() > MAX_RECORD_BYTES {
                    return Err("A record exceeds the 2 MB preview limit. Please open the original file. / 单条记录超过 2 MB，请打开原文件。".to_string());
                }
            }
        }
    }

    fn parse_cells(record: &str, delimiter: char) -> Result<Vec<String>, String> {
        let mut values = Vec::new();
        let mut value = String::new();
        let mut quoted = false;
        let chars: Vec<char> = record.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            let ch = chars[i];
            if ch == '"' {
                if quoted && i + 1 < chars.len() && chars[i + 1] == '"' {
                    value.push('"');
                    i += 1;
                } else {
                    quoted = !quoted;
                }
            } else if ch == delimiter && !quoted {
                values.push(std::mem::take(&mut value));
                if values.len() >= MAX_COLUMNS {
                    return Err("A record exceeds 16,384 columns; open externally. / 单条记录超过 16,384 列，请使用系统应用打开。".to_string());
                }
            } else {
                value.push(ch);
            }
            i += 1;
        }
        values.push(value);
        Ok(values)
    }

    fn page(&mut self, page: usize) -> Result<Value, String> {
        if self.header.is_none() {
            let mut pos = self.offsets[0];
            let mut line: Option<String>;
            loop {
                let (rec, next_pos) = self.read_record_from(pos)?;
                pos = next_pos;
                line = rec;
                match &line {
                    Some(l) if l.trim().is_empty() => continue,
                    _ => break,
                }
            }
            let parsed = Self::parse_cells(line.as_deref().unwrap_or(""), self.delimiter)?;
            self.header = Some(parsed);
            self.offsets[0] = pos;
        }

        if page >= self.offsets.len() {
            return Err("Page not indexed".to_string());
        }

        let mut pos = self.offsets[page];
        let mut rows: Vec<Vec<String>> = Vec::new();
        let mut characters = 0usize;

        while rows.len() < TABLE_ROWS {
            let (rec_opt, next_pos) = self.read_record_from(pos)?;
            pos = next_pos;
            let Some(rec) = rec_opt else {
                break;
            };
            if rec.trim().is_empty() {
                continue;
            }
            let parsed = Self::parse_cells(&rec, self.delimiter)?;
            characters += rec.chars().count();
            rows.push(parsed);
            if characters >= PAGE_CHARS {
                break;
            }
        }

        let mut next_offset;
        let has_next;
        loop {
            next_offset = pos;
            let (lookahead, after_look) = self.read_record_from(pos)?;
            pos = after_look;
            match lookahead {
                None => {
                    has_next = false;
                    break;
                }
                Some(l) if l.trim().is_empty() => continue,
                Some(_) => {
                    has_next = true;
                    break;
                }
            }
        }

        if page + 1 < self.offsets.len() {
            self.offsets[page + 1] = next_offset;
            self.row_offsets[page + 1] = self.row_offsets[page] + rows.len();
        } else {
            self.offsets.push(next_offset);
            self.row_offsets.push(self.row_offsets[page] + rows.len());
        }

        let header = self.header.clone().unwrap_or_default();
        let max_cols = header
            .len()
            .max(rows.iter().map(|r| r.len()).max().unwrap_or(0));

        Ok(json!({
            "header": header,
            "rows": rows,
            "page": page,
            "startRow": self.row_offsets[page],
            "columns": max_cols,
            "hasNext": has_next,
            "note": "",
            "bytesRead": self.bytes_read,
        }))
    }
}

struct SpreadsheetState {
    sheet_name: String,
    header: Vec<String>,
    rows: Vec<Vec<String>>,
    starts: Vec<usize>,
    bytes_read: usize,
}

impl SpreadsheetState {
    fn open(path: &Path, snap: FileSnapshot) -> Result<Self, String> {
        if path
            .extension()
            .and_then(|s| s.to_str())
            .map(|e| e.eq_ignore_ascii_case("xls"))
            .unwrap_or(false)
            && snap.size > 128 * 1024 * 1024
        {
            return Err("Legacy XLS exceeds the 128 MB preview budget; use the system application. / XLS 超过 128 MB 预览预算。".to_string());
        }
        let mut workbook = open_workbook_auto(path).map_err(|e| e.to_string())?;
        let sheet_name = workbook
            .sheet_names()
            .first()
            .cloned()
            .ok_or_else(|| "No readable worksheet".to_string())?;
        let range = workbook
            .worksheet_range(&sheet_name)
            .map_err(|e| e.to_string())?;

        let mut all_rows: Vec<Vec<String>> = Vec::new();
        for r in range.rows() {
            let mut row_vals: Vec<String> = r.iter().map(format_cell_data).collect();
            while row_vals.last().map(|s| s.is_empty()).unwrap_or(false) {
                row_vals.pop();
            }
            if row_vals.iter().any(|v| !v.is_empty()) {
                all_rows.push(row_vals);
            }
        }

        let (header, data_rows) = if all_rows.is_empty() {
            (Vec::new(), Vec::new())
        } else {
            let h = all_rows.remove(0);
            (h, all_rows)
        };

        Ok(Self {
            sheet_name,
            header,
            rows: data_rows,
            starts: vec![0],
            bytes_read: snap.size as usize,
        })
    }

    fn page(&mut self, page: usize) -> Result<Value, String> {
        let start = *self
            .starts
            .get(page)
            .unwrap_or(&(page * TABLE_ROWS));
        let mut out_rows = Vec::new();
        let mut chars = 0usize;
        let end = (start + TABLE_ROWS).min(self.rows.len());
        for row in self.rows.get(start..end).unwrap_or(&[]) {
            let row_chars: usize = row.iter().map(|s| s.chars().count()).sum();
            chars += row_chars;
            out_rows.push(row.clone());
            if chars >= PAGE_CHARS {
                break;
            }
        }
        let keep = out_rows.len();
        let next_start = start + keep;
        if page + 1 < self.starts.len() {
            self.starts[page + 1] = next_start;
        } else {
            self.starts.push(next_start);
        }
        Ok(json!({
            "header": self.header,
            "rows": out_rows,
            "page": page,
            "startRow": start + 1,
            "hasNext": next_start < self.rows.len(),
            "sheetName": self.sheet_name,
            "note": "",
            "bytesRead": self.bytes_read,
        }))
    }
}

fn format_cell_data(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.clone(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => {
            if f.fract() == 0.0 && f.abs() < 1e15 {
                format!("{}", *f as i64)
            } else {
                f.to_string()
            }
        }
        Data::Bool(b) => if *b { "TRUE" } else { "FALSE" }.to_string(),
        Data::DateTime(dt) => dt.to_string(),
        Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("{:?}", e),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ArchiveFormat {
    Zip,
    Tar,
    TarGz,
    Gzip,
}

#[derive(Clone, Serialize)]
struct ArchiveEntryInfo {
    id: usize,
    name: String,
    size: u64,
    #[serde(rename = "type")]
    entry_type: String,
    encrypted: bool,
}

struct ArchiveState {
    path: PathBuf,
    format: ArchiveFormat,
    listed_entries: Option<Vec<ArchiveEntryInfo>>,
    limited: bool,
    text_cache: HashMap<(usize, usize), Value>,
    text_cache_order: VecDeque<(usize, usize)>,
}

impl ArchiveState {
    fn open(path: &Path) -> Result<Self, String> {
        let lower = path.to_string_lossy().to_ascii_lowercase();
        let format = if lower.ends_with(".zip") {
            ArchiveFormat::Zip
        } else if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
            ArchiveFormat::TarGz
        } else if lower.ends_with(".tar") {
            ArchiveFormat::Tar
        } else {
            ArchiveFormat::Gzip
        };
        Ok(Self {
            path: path.to_path_buf(),
            format,
            listed_entries: None,
            limited: false,
            text_cache: HashMap::new(),
            text_cache_order: VecDeque::new(),
        })
    }

    fn ensure_index(&mut self) -> Result<(), String> {
        if self.listed_entries.is_some() {
            return Ok(());
        }
        let mut list = Vec::new();
        let mut total_bytes = 0usize;
        let mut limited = false;

        match self.format {
            ArchiveFormat::Zip => {
                let f = File::open(&self.path).map_err(|e| e.to_string())?;
                let mut z = ZipArchive::new(f).map_err(|e| e.to_string())?;
                for i in 0..z.len() {
                    if list.len() >= ARCHIVE_MAX_ENTRIES || total_bytes >= ARCHIVE_LIST_MAX_BYTES {
                        limited = true;
                        break;
                    }
                    let entry = z.by_index_raw(i).map_err(|e| e.to_string())?;
                    let name = entry.name().to_string();
                    if name.len() > 65536 {
                        return Err("Invalid archive member / 无效的压缩包成员".to_string());
                    }
                    let mode = (entry.unix_mode().unwrap_or(0) >> 12) & 0xF;
                    let entry_type = if name.ends_with('/') {
                        "directory"
                    } else if mode == 0xA {
                        "link"
                    } else {
                        "file"
                    }
                    .to_string();
                    total_bytes += name.len() * 2 + 128;
                    list.push(ArchiveEntryInfo {
                        id: i,
                        name,
                        size: entry.size(),
                        entry_type,
                        encrypted: entry.encrypted(),
                    });
                }
            }
            ArchiveFormat::Gzip => {
                let base = self
                    .path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("member");
                let inner_name = base
                    .strip_suffix(".gz")
                    .or_else(|| base.strip_suffix(".GZ"))
                    .unwrap_or(base)
                    .to_string();
                list.push(ArchiveEntryInfo {
                    id: 0,
                    name: inner_name,
                    size: 0,
                    entry_type: "file".to_string(),
                    encrypted: false,
                });
            }
            ArchiveFormat::Tar | ArchiveFormat::TarGz => {
                let f = File::open(&self.path).map_err(|e| e.to_string())?;
                let reader: Box<dyn Read> = if self.format == ArchiveFormat::TarGz {
                    Box::new(GzDecoder::new(BufReader::new(f)))
                } else {
                    Box::new(BufReader::new(f))
                };
                let mut archive = tar::Archive::new(reader);
                let entries = archive.entries().map_err(|e| e.to_string())?;
                for (id, ent_res) in entries.enumerate() {
                    if list.len() >= ARCHIVE_MAX_ENTRIES || total_bytes >= ARCHIVE_LIST_MAX_BYTES {
                        limited = true;
                        break;
                    }
                    let ent = ent_res.map_err(|e| e.to_string())?;
                    let header = ent.header();
                    let name = ent
                        .path()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    if name.len() > 65536 {
                        return Err("Invalid archive member / 无效的压缩包成员".to_string());
                    }
                    let etype = match header.entry_type() {
                        tar::EntryType::Regular | tar::EntryType::Continuous => "file",
                        tar::EntryType::Directory => "directory",
                        _ => "link",
                    }
                    .to_string();
                    let size = header.size().unwrap_or(0);
                    total_bytes += name.len() * 2 + 128;
                    list.push(ArchiveEntryInfo {
                        id,
                        name,
                        size,
                        entry_type: etype,
                        encrypted: false,
                    });
                }
            }
        }

        self.listed_entries = Some(list);
        self.limited = limited;
        Ok(())
    }

    fn read_member_bytes(&mut self, entry_id: usize, limit: Option<usize>) -> Result<Vec<u8>, String> {
        self.ensure_index()?;
        let entries = self.listed_entries.as_ref().unwrap();
        let info = entries
            .get(entry_id)
            .ok_or_else(|| "Member not found / 未找到成员".to_string())?;
        if info.entry_type != "file" {
            return Err("Directories and links are not opened / 不打开目录或链接".to_string());
        }
        if info.encrypted {
            return Err(
                "Encrypted member: use your archive application / 加密成员请使用压缩软件打开"
                    .to_string(),
            );
        }
        if let Some(max_b) = limit {
            if info.size > max_b as u64 {
                return Err("Image exceeds the 16 MB in-memory preview budget / 图片超过 16 MB 内存预览预算".to_string());
            }
        }

        let mut buf = Vec::new();
        let read_bounded = |reader: &mut dyn Read, dst: &mut Vec<u8>| -> Result<(), String> {
            if let Some(max_b) = limit {
                let mut take = reader.take((max_b + 1) as u64);
                take.read_to_end(dst).map_err(|e| e.to_string())?;
                if dst.len() > max_b {
                    return Err("Member exceeds 16 MB / 成员超过 16 MB".to_string());
                }
            } else {
                reader.read_to_end(dst).map_err(|e| e.to_string())?;
            }
            Ok(())
        };

        match self.format {
            ArchiveFormat::Zip => {
                let f = File::open(&self.path).map_err(|e| e.to_string())?;
                let mut z = ZipArchive::new(f).map_err(|e| e.to_string())?;
                let mut zf = z.by_index(entry_id).map_err(|e| e.to_string())?;
                read_bounded(&mut zf, &mut buf)?;
            }
            ArchiveFormat::Gzip => {
                let f = File::open(&self.path).map_err(|e| e.to_string())?;
                let mut gz = GzDecoder::new(BufReader::new(f));
                read_bounded(&mut gz, &mut buf)?;
            }
            ArchiveFormat::Tar | ArchiveFormat::TarGz => {
                let f = File::open(&self.path).map_err(|e| e.to_string())?;
                let reader: Box<dyn Read> = if self.format == ArchiveFormat::TarGz {
                    Box::new(GzDecoder::new(BufReader::new(f)))
                } else {
                    Box::new(BufReader::new(f))
                };
                let mut archive = tar::Archive::new(reader);
                let mut found = false;
                for (id, ent_res) in archive.entries().map_err(|e| e.to_string())?.enumerate() {
                    let mut ent = ent_res.map_err(|e| e.to_string())?;
                    if id == entry_id {
                        read_bounded(&mut ent, &mut buf)?;
                        found = true;
                        break;
                    }
                }
                if !found {
                    return Err("Member not found / 未找到成员".to_string());
                }
            }
        }
        Ok(buf)
    }

    fn list_page(&mut self, page: usize) -> Result<Value, String> {
        self.ensure_index()?;
        let entries = self.listed_entries.as_ref().unwrap();
        let start = page * ARCHIVE_LIST_ROWS;
        let end = (start + ARCHIVE_LIST_ROWS).min(entries.len());
        let slice = if start < entries.len() {
            entries[start..end].to_vec()
        } else {
            Vec::new()
        };
        let has_next = end < entries.len() && !self.limited;
        Ok(json!({
            "entries": slice,
            "hasNext": has_next,
            "limited": self.limited,
            "page": page,
        }))
    }

    fn text_page(&mut self, entry_id: usize, page: usize) -> Result<Value, String> {
        if let Some(cached) = self.text_cache.get(&(entry_id, page)) {
            return Ok(cached.clone());
        }
        let raw = self.read_member_bytes(entry_id, None)?;
        let sample = &raw[..raw.len().min(8192)];
        let (encoding, _) = if sample.len() >= 2 && sample[0] == 0xFF && sample[1] == 0xFE {
            (TextEnc::Utf16Le, 2)
        } else if sample.len() >= 2 && sample[0] == 0xFE && sample[1] == 0xFF {
            (TextEnc::Utf16Be, 2)
        } else {
            if memchr(0, sample).is_some() {
                return Err("Binary member: text preview unavailable / 二进制成员无法按文本预览".to_string());
            }
            let ctrl = sample
                .iter()
                .filter(|&&b| b < 9 || (b > 13 && b < 32))
                .count();
            if ctrl > 80 {
                return Err("Binary member / 二进制成员".to_string());
            }
            let (enc, bom) = detect_encoding(sample);
            (enc, bom)
        };

        let decoded = decode_exact(&raw, encoding);
        let mut cursor = 0usize;
        let mut start_line = 1usize;
        let mut cur_page = 0usize;
        let mut previous_cr = false;

        loop {
            let remaining = &decoded[cursor..];
            if remaining.is_empty() && cur_page > 0 && cur_page <= page {
                return Err("End of member / 已到成员末尾".to_string());
            }
            let mut take_bytes = remaining.len().min(ARCHIVE_PAGE_BYTES);
            while take_bytes > 0 && !remaining.is_char_boundary(take_bytes) {
                take_bytes -= 1;
            }
            if cursor + take_bytes < decoded.len() {
                if let Some(nl) = memrchr(b'\n', &remaining.as_bytes()[..take_bytes]) {
                    if nl > 0 {
                        take_bytes = nl + 1;
                    }
                }
            }
            let chunk = &remaining[..take_bytes];
            cursor += take_bytes;
            let has_next = cursor < decoded.len();
            let result = json!({
                "page": cur_page,
                "text": chunk,
                "startLine": start_line,
                "hasNext": has_next,
                "note": "",
            });
            self.text_cache.insert((entry_id, cur_page), result.clone());
            self.text_cache_order.push_back((entry_id, cur_page));
            if self.text_cache.len() > 8 {
                if let Some(old_k) = self.text_cache_order.pop_front() {
                    self.text_cache.remove(&old_k);
                }
            }
            if cur_page == page {
                return Ok(result);
            }
            let line_delta = count_line_breaks(chunk)
                - usize::from(previous_cr && chunk.starts_with('\n'));
            start_line += line_delta;
            previous_cr = chunk.ends_with('\r');
            cur_page += 1;
            if !has_next {
                return Err("End of member / 已到成员末尾".to_string());
            }
        }
    }

    fn blob(&mut self, entry_id: usize) -> Result<Value, String> {
        let bytes = self.read_member_bytes(entry_id, Some(ARCHIVE_BLOB_BYTES))?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(json!({ "bytesBase64": b64 }))
    }
}

enum SessionBackend {
    Text(TextState),
    Table(TableState),
    Spreadsheet(SpreadsheetState),
    Archive(ArchiveState),
}

struct PreviewSession {
    path: PathBuf,
    kind: String,
    snapshot: FileSnapshot,
    backend: Option<SessionBackend>,
}

pub struct PreviewManager {
    sessions: StdMutex<HashMap<String, Arc<AsyncMutex<PreviewSession>>>>,
}

impl PreviewManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            sessions: StdMutex::new(HashMap::new()),
        })
    }

    pub fn open(&self, path: PathBuf, kind: String) -> Result<String, String> {
        if !path.is_absolute() || !matches!(kind.as_str(), "text" | "table" | "archive") {
            return Err("Invalid preview request".to_string());
        }
        let mut guard = self.sessions.lock().unwrap();
        if guard.len() >= MAX_SESSIONS {
            return Err("Close an existing preview before opening more files".to_string());
        }
        let snap = FileSnapshot::capture(&path)?;
        let id = uuid::Uuid::new_v4().to_string();
        let session = PreviewSession {
            path,
            kind,
            snapshot: snap,
            backend: None,
        };
        guard.insert(id.clone(), Arc::new(AsyncMutex::new(session)));
        Ok(id)
    }

    pub fn get(&self, id: &str) -> Option<Arc<AsyncMutex<PreviewSession>>> {
        self.sessions.lock().unwrap().get(id).cloned()
    }

    pub fn close(&self, id: &str) -> bool {
        self.sessions.lock().unwrap().remove(id).is_some()
    }
}

impl PreviewSession {
    fn ensure_backend(&mut self) -> Result<&mut SessionBackend, String> {
        let is_archive = self.kind == "archive";
        self.snapshot.verify_unchanged(&self.path, is_archive)?;
        if self.backend.is_none() {
            let lower = self.path.to_string_lossy().to_ascii_lowercase();
            let backend = if self.kind == "archive" {
                SessionBackend::Archive(ArchiveState::open(&self.path)?)
            } else if self.kind == "text" {
                SessionBackend::Text(TextState::open(&self.path, self.snapshot)?)
            } else if lower.ends_with(".xlsx")
                || lower.ends_with(".xls")
                || lower.ends_with(".xlsb")
                || lower.ends_with(".ods")
            {
                SessionBackend::Spreadsheet(SpreadsheetState::open(&self.path, self.snapshot)?)
            } else {
                SessionBackend::Table(TableState::open(&self.path, self.snapshot)?)
            };
            self.backend = Some(backend);
        }
        Ok(self.backend.as_mut().unwrap())
    }

    pub fn handle_page(&mut self, request: &Value) -> Result<Value, String> {
        let backend = self.ensure_backend()?;
        match backend {
            SessionBackend::Text(st) => {
                let page = request.as_u64().or_else(|| request.get("page").and_then(|v| v.as_u64())).unwrap_or(0) as usize;
                st.page(page)
            }
            SessionBackend::Table(st) => {
                let page = request.as_u64().or_else(|| request.get("page").and_then(|v| v.as_u64())).unwrap_or(0) as usize;
                st.page(page)
            }
            SessionBackend::Spreadsheet(st) => {
                let page = request.as_u64().or_else(|| request.get("page").and_then(|v| v.as_u64())).unwrap_or(0) as usize;
                st.page(page)
            }
            SessionBackend::Archive(st) => {
                let action = request
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let page = request
                    .get("page")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as usize;
                let entry = request
                    .get("entry")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as usize;
                match action {
                    "list" => st.list_page(page),
                    "text" => st.text_page(entry, page),
                    "blob" => st.blob(entry),
                    _ => Err("Invalid archive request".to_string()),
                }
            }
        }
    }

    pub fn handle_search(
        &mut self,
        query: &str,
        case_sensitive: bool,
        use_regex: bool,
        max_matches: usize,
    ) -> Result<Value, String> {
        let backend = self.ensure_backend()?;
        match backend {
            SessionBackend::Text(st) => st.search(query, case_sensitive, use_regex, max_matches),
            _ => Err("Search is only supported for text preview sessions".to_string()),
        }
    }
}

pub async fn preview_open(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(data): Json<Value>,
) -> Response {
    let path_str = data.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
    let kind = data.get("kind").and_then(|v| v.as_str()).unwrap_or("").trim();
    if path_str.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": "Invalid preview request" })),
        )
            .into_response();
    }
    let fpath = PathBuf::from(path_str);
    let token = headers
        .get("X-PrimiGenius-Desktop")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);
    if !fpath.is_file() || !state.is_allowed_preview_file(&fpath, token.as_deref()) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "message": "Access denied" })),
        )
            .into_response();
    }
    match state.preview_manager.open(fpath, kind.to_string()) {
        Ok(id) => Json(json!({ "status": "success", "id": id })).into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": msg })),
        )
            .into_response(),
    }
}

pub async fn preview_page(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let id = data.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let Some(sess_arc) = state.preview_manager.get(id) else {
        return Json(json!({ "error": "Preview closed" })).into_response();
    };
    let page_req = data.get("page").cloned().unwrap_or(json!(0));
    let req_id = data.get("reqId").cloned().unwrap_or(Value::Null);

    let res = tokio::task::spawn_blocking(move || {
        let mut sess = sess_arc.blocking_lock();
        sess.handle_page(&page_req)
    })
    .await;

    match res {
        Ok(Ok(mut val)) => {
            if !req_id.is_null() {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("id".into(), req_id);
                }
            }
            Json(val).into_response()
        }
        Ok(Err(e)) => Json(json!({ "id": req_id, "error": e })).into_response(),
        Err(e) => Json(json!({ "id": req_id, "error": e.to_string() })).into_response(),
    }
}

pub async fn preview_search(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let id = data.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let query = data
        .get("query")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let case_sensitive = data
        .get("caseSensitive")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let use_regex = data.get("regex").and_then(|v| v.as_bool()).unwrap_or(false);
    let max_matches = data
        .get("maxMatches")
        .and_then(|v| v.as_u64())
        .unwrap_or(100) as usize;

    let Some(sess_arc) = state.preview_manager.get(id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "Preview closed" })),
        )
            .into_response();
    };
    let res = tokio::task::spawn_blocking(move || {
        let mut sess = sess_arc.blocking_lock();
        sess.handle_search(&query, case_sensitive, use_regex, max_matches)
    })
    .await;

    match res {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": e })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "status": "error", "message": e.to_string() })),
        )
            .into_response(),
    }
}

pub async fn preview_close(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let id = data.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let closed = state.preview_manager.close(id);
    Json(json!({ "status": "success", "closed": closed })).into_response()
}

// ==========================================
// Filesystem & /r/* File Routes (Parity)
// ==========================================

#[derive(Deserialize)]
pub struct ListDirQuery {
    pub path: Option<String>,
    pub recursive: Option<String>,
}

pub async fn list_dir(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ListDirQuery>,
) -> Response {
    let Some(raw_path) = q.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Json(json!({ "status": "error", "message": "path required" })).into_response();
    };
    let abs = PathBuf::from(raw_path);
    let allow_all = std::env::var("ALLOW_LIST_ALL").ok().as_deref() == Some("1");
    let allowed = allow_all
        || is_subpath(&abs, &state.paths.user_docs, true)
        || is_subpath(&abs, &state.paths.plugins_dir, true)
        || is_subpath(&abs, &state.paths.app_install_dir, true);
    if !allowed {
        return Json(json!({ "status": "error", "message": "Access denied" })).into_response();
    }
    if !abs.exists() {
        return Json(json!({ "status": "error", "message": "Path not found" })).into_response();
    }

    let recursive = q.recursive.as_deref() == Some("1");
    let mut files = Vec::new();
    if recursive {
        let mut stack = vec![abs];
        while let Some(d) = stack.pop() {
            if let Ok(rd) = fs::read_dir(&d) {
                for ent in rd.flatten() {
                    let p = ent.path();
                    if p.is_file() {
                        files.push(p.to_string_lossy().into_owned());
                    } else if p.is_dir() {
                        stack.push(p);
                    }
                }
            }
        }
    } else if let Ok(rd) = fs::read_dir(&abs) {
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_file() {
                files.push(p.to_string_lossy().into_owned());
            }
        }
    }
    Json(json!({ "status": "success", "files": files })).into_response()
}

pub async fn get_app_paths(State(state): State<Arc<AppState>>) -> Response {
    Json(json!({
        "status": "success",
        "appInstallDir": slash_path(&state.paths.app_install_dir),
        "outputsDir": slash_path(&state.paths.user_docs),
    }))
    .into_response()
}

pub async fn remove_dir(
    State(state): State<Arc<AppState>>,
    Json(data): Json<Value>,
) -> Response {
    let Some(target_str) = data.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
        return Json(json!({ "status": "error", "message": "path required" })).into_response();
    };
    let abs_target = PathBuf::from(target_str);
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default();
    let bio_fw_dir = home.join("Documents").join("BioFramework");

    let protected_roots = [
        state.paths.app_install_dir.clone(),
        state.paths.user_docs.clone(),
        bio_fw_dir.clone(),
        state.paths.app_install_dir.join("backend"),
        state.paths.app_install_dir.join("src"),
        state.paths.app_install_dir.join("plugins"),
        state.paths.app_install_dir.join("runtime"),
        state.paths.app_install_dir.join("node_modules"),
    ];
    let target_key = norm_case_string(&abs_target);
    for root in &protected_roots {
        if norm_case_string(root) == target_key {
            return Json(json!({
                "status": "error",
                "message": "Access denied: cannot remove protected root directory"
            }))
            .into_response();
        }
    }
    for core_dir in ["backend", "src", "plugins", "runtime", "node_modules"] {
        if is_subpath(&abs_target, &state.paths.app_install_dir.join(core_dir), true) {
            return Json(json!({
                "status": "error",
                "message": "Access denied: protected application directory"
            }))
            .into_response();
        }
    }

    let auth_roots: Vec<PathBuf> = state
        .authorized_output_roots
        .read()
        .map(|g| g.iter().cloned().collect())
        .unwrap_or_default();
    let allow_all = std::env::var("ALLOW_LIST_ALL").ok().as_deref() == Some("1");
    let allowed = allow_all
        || is_subpath(&abs_target, &state.paths.user_docs, false)
        || is_subpath(&abs_target, &state.paths.app_install_dir, false)
        || is_subpath(&abs_target, &bio_fw_dir, false)
        || auth_roots.iter().any(|r| is_subpath(&abs_target, r, true));

    if !allowed {
        return Json(json!({ "status": "error", "message": "Access denied" })).into_response();
    }
    if !abs_target.exists() {
        return Json(json!({ "status": "error", "message": "Path not found" })).into_response();
    }
    match fs::remove_dir_all(&abs_target) {
        Ok(()) => Json(json!({ "status": "success" })).into_response(),
        Err(e) => Json(json!({ "status": "error", "message": e.to_string() })).into_response(),
    }
}

#[derive(Deserialize)]
pub struct ROutputsQuery {
    #[serde(rename = "outDir")]
    pub out_dir: Option<String>,
    pub path: Option<String>,
}

pub async fn r_list_outputs(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ROutputsQuery>,
) -> Response {
    let default_r_outputs = state.paths.user_docs.join("r_outputs");
    let custom = q.out_dir.as_deref().unwrap_or("").trim();
    let out_root = if !custom.is_empty() && Path::new(custom).is_absolute() {
        PathBuf::from(custom)
    } else {
        default_r_outputs
    };
    if !out_root.exists() {
        let s = out_root.to_string_lossy().into_owned();
        return Json(json!({
            "status": "success",
            "files": [],
            "folders": [],
            "dir": s,
            "current_path": s,
        }))
        .into_response();
    }
    state.register_authorized_output_root(&out_root);

    let list_dir = if let Some(cur) = q.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(cur);
        if !is_subpath(&p, &out_root, true) {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({ "status": "error", "message": "Access denied" })),
            )
                .into_response();
        }
        p
    } else {
        out_root.clone()
    };

    let mut files = Vec::new();
    let mut folders = Vec::new();
    let rd = match fs::read_dir(&list_dir) {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "status": "error", "message": e.to_string() })),
            )
                .into_response()
        }
    };
    for ent in rd.flatten() {
        let full = ent.path();
        let name = ent.file_name().to_string_lossy().into_owned();
        if full.is_file() {
            let size = ent.metadata().map(|m| m.len()).unwrap_or(0);
            let ext = full
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| format!(".{}", s.to_ascii_lowercase()))
                .unwrap_or_default();
            let is_image = matches!(
                ext.as_str(),
                ".png" | ".jpg" | ".jpeg" | ".gif" | ".bmp" | ".tiff" | ".tif" | ".svg"
            );
            files.push(json!({
                "name": name,
                "size": size,
                "ext": ext,
                "is_image": is_image,
                "path": slash_path(&full),
            }));
        } else if full.is_dir() {
            folders.push(json!({
                "name": name,
                "path": slash_path(&full),
            }));
        }
    }
    files.sort_by(|a, b| {
        a.get("name")
            .and_then(|v| v.as_str())
            .cmp(&b.get("name").and_then(|v| v.as_str()))
    });
    folders.sort_by(|a, b| {
        a.get("name")
            .and_then(|v| v.as_str())
            .cmp(&b.get("name").and_then(|v| v.as_str()))
    });

    let parent_path = if norm_case_string(&list_dir) != norm_case_string(&out_root) {
        list_dir.parent().map(slash_path)
    } else {
        None
    };

    Json(json!({
        "status": "success",
        "files": files,
        "folders": folders,
        "dir": out_root.to_string_lossy().into_owned(),
        "current_path": slash_path(&list_dir),
        "parent_path": parent_path,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct FilePathQuery {
    pub path: Option<String>,
    pub _pg_token: Option<String>,
}

fn contains_cjk(text: &str) -> bool {
    text.chars().any(|c| {
        matches!(
            c as u32,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xFF00..=0xFFEF | 0x3000..=0x303F
        )
    })
}

pub async fn r_read_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: axum::http::Uri,
    Query(q): Query<FilePathQuery>,
) -> Response {
    let fpath_str = q.path.as_deref().unwrap_or("").trim();
    if fpath_str.is_empty() || !Path::new(fpath_str).is_file() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "File not found" })),
        )
            .into_response();
    }
    let fpath = PathBuf::from(fpath_str);
    let hdr_token = headers
        .get("X-PrimiGenius-Desktop")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string)
        .or_else(|| q._pg_token.clone());
    let _ = uri;
    if !state.is_allowed_preview_file(&fpath, hdr_token.as_deref()) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "message": "Access denied" })),
        )
            .into_response();
    }

    let mut f = match File::open(&fpath) {
        Ok(file) => file,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "status": "error", "message": e.to_string() })),
            )
                .into_response()
        }
    };
    let mut raw = vec![0u8; 5 * 1024 * 1024];
    let n = f.read(&mut raw).unwrap_or(0);
    raw.truncate(n);

    let has_high = raw.iter().take(1024).any(|&b| b > 127);
    let content = if has_high {
        let mut chosen = None;
        if let Ok(s) = std::str::from_utf8(&raw) {
            if !s.contains('\u{FFFD}') && contains_cjk(s) {
                chosen = Some(s.to_string());
            }
        }
        if chosen.is_none() {
            let (cow, _, had_err) = GBK.decode(&raw);
            if !had_err && !cow.contains('\u{FFFD}') && contains_cjk(&cow) {
                chosen = Some(cow.into_owned());
            }
        }
        if chosen.is_none() {
            let (cow, _, had_err) = GB18030.decode(&raw);
            if !had_err && !cow.contains('\u{FFFD}') && contains_cjk(&cow) {
                chosen = Some(cow.into_owned());
            }
        }
        chosen.unwrap_or_else(|| String::from_utf8_lossy(&raw).into_owned())
    } else {
        String::from_utf8_lossy(&raw).into_owned()
    };

    let name = fpath
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    Json(json!({ "status": "success", "content": content, "name": name })).into_response()
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext {
        ".pdf" => "application/pdf",
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".gif" => "image/gif",
        ".svg" => "image/svg+xml",
        ".csv" => "text/csv",
        ".tsv" => "text/tab-separated-values",
        ".txt" => "text/plain",
        ".json" => "application/json",
        ".html" | ".htm" => "text/html",
        ".css" => "text/css",
        ".js" => "application/javascript",
        ".xml" => "application/xml",
        ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".xls" => "application/vnd.ms-excel",
        _ => "application/octet-stream",
    }
}

pub async fn r_serve_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<FilePathQuery>,
) -> Response {
    let fpath_str = q.path.as_deref().unwrap_or("").trim();
    if fpath_str.is_empty() || !Path::new(fpath_str).is_file() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "file not found" })),
        )
            .into_response();
    }
    let fpath = PathBuf::from(fpath_str);
    let token = headers
        .get("X-PrimiGenius-Desktop")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string)
        .or_else(|| q._pg_token.clone());
    if !state.is_allowed_preview_file(&fpath, token.as_deref()) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "message": "Access denied" })),
        )
            .into_response();
    }
    serve_path_with_range(&fpath, &headers).await
}

pub async fn serve_r_output(
    State(state): State<Arc<AppState>>,
    AxumPath(filename): AxumPath<String>,
    headers: HeaderMap,
    Query(q): Query<ROutputsQuery>,
) -> Response {
    let default_r_outputs = state.paths.user_docs.join("r_outputs");
    let custom = q.out_dir.as_deref().unwrap_or("").trim();
    let out_root = if !custom.is_empty() && Path::new(custom).is_absolute() {
        PathBuf::from(custom)
    } else {
        default_r_outputs
    };
    if !out_root.exists() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "no outputs yet" })),
        )
            .into_response();
    }
    let safe_path = out_root.join(filename.trim_start_matches('/'));
    if !is_subpath(&safe_path, &out_root, true) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "message": "Access denied" })),
        )
            .into_response();
    }
    if !safe_path.is_file() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "file not found" })),
        )
            .into_response();
    }
    serve_path_with_range(&safe_path, &headers).await
}

async fn serve_path_with_range(fpath: &Path, headers: &HeaderMap) -> Response {
    let ext = fpath
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();
    let mime = mime_for_ext(&ext);

    let Ok(file) = tokio::fs::File::open(fpath).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "file not found" })),
        )
            .into_response();
    };
    let size = file.metadata().await.map(|m| m.len()).unwrap_or(0);

    let mut status = StatusCode::OK;
    let mut start = 0u64;
    let mut end = size.saturating_sub(1);

    if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some(spec) = range_val.strip_prefix("bytes=") {
            if let Some((s_str, e_str)) = spec.split_once('-') {
                let parsed_start = if s_str.is_empty() {
                    let suffix = e_str.parse::<u64>().unwrap_or(0);
                    size.saturating_sub(suffix)
                } else {
                    s_str.parse::<u64>().unwrap_or(u64::MAX)
                };
                let parsed_end = if !s_str.is_empty() && !e_str.is_empty() {
                    e_str.parse::<u64>().unwrap_or(size).min(size.saturating_sub(1))
                } else {
                    size.saturating_sub(1)
                };
                if parsed_start >= size || parsed_start > parsed_end {
                    let mut resp = Response::new(Body::empty());
                    *resp.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
                    resp.headers_mut().insert(
                        header::CONTENT_RANGE,
                        format!("bytes */{}", size).parse().unwrap(),
                    );
                    return resp;
                }
                start = parsed_start;
                end = parsed_end;
                status = StatusCode::PARTIAL_CONTENT;
            }
        }
    }

    let length = if size == 0 { 0 } else { end - start + 1 };
    let mut file = file;
    if start > 0 {
        use tokio::io::AsyncSeekExt;
        let _ = file.seek(SeekFrom::Start(start)).await;
    }
    let limited = tokio::io::AsyncReadExt::take(file, length);
    let stream = futures_util::stream::unfold(Some(limited), |opt_reader| async move {
        let mut reader = opt_reader?;
        let mut buf = vec![0u8; 64 * 1024];
        match tokio::io::AsyncReadExt::read(&mut reader, &mut buf).await {
            Ok(0) | Err(_) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<bytes::Bytes, std::io::Error>(bytes::Bytes::from(buf)), Some(reader)))
            }
        }
    });

    let mut resp = Response::new(Body::from_stream(stream));
    *resp.status_mut() = status;
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, mime.parse().unwrap());
    resp.headers_mut().insert(
        header::CONTENT_LENGTH,
        length.to_string().parse().unwrap(),
    );
    resp.headers_mut()
        .insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    resp.headers_mut()
        .insert("X-Content-Type-Options", "nosniff".parse().unwrap());
    if status == StatusCode::PARTIAL_CONTENT {
        resp.headers_mut().insert(
            header::CONTENT_RANGE,
            format!("bytes {}-{}/{}", start, end, size).parse().unwrap(),
        );
    }
    if matches!(ext.as_str(), ".svg" | ".html" | ".htm" | ".xml") {
        resp.headers_mut().insert(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:;"
                .parse()
                .unwrap(),
        );
    }
    resp
}
