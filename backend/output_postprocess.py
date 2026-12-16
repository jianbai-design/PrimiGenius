"""Streaming, O(1)-per-sample, atomic mount-path stripping for plugin outputs."""

import os
import re
import uuid

TEXT_EXTS = frozenset({
    '.txt', '.csv', '.tsv', '.tab', '.count', '.log', '.summary',
    '.counts', '.matrix', '.results', '.table', '.out', '.xls',
})
SKIP_EXTS = frozenset({
    '.bam', '.bai', '.gz', '.zip', '.tar', '.rar', '.7z', '.ht2',
    '.fa', '.fasta', '.fq', '.fastq', '.sam', '.bed', '.gtf', '.gff',
    '.png', '.jpg', '.pdf', '.svg',
})
SYSTEM_LOG_RE = re.compile(
    r'PrimiGenius\.\d{4}-\d{2}-\d{2}(?:_\d{2}-\d{2}-\d{2})?\.log',
    re.IGNORECASE,
)

MAX_FULL_SCAN_BYTES = 64 * 1024 * 1024
LARGE_FILE_HEAD_PROBE_BYTES = 2 * 1024 * 1024
STREAM_CHUNK_CHARS = 1024 * 1024


def snapshot_output_dir(out_dir):
    """Capture regular-file (mtime_ns, size) signatures before a task runs."""
    snapshot = {}
    if not out_dir or not os.path.isdir(out_dir):
        return snapshot
    try:
        with os.scandir(out_dir) as it:
            for entry in it:
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    st = entry.stat(follow_symlinks=False)
                    snapshot[entry.name] = (st.st_mtime_ns, st.st_size)
                except OSError:
                    continue
    except OSError:
        pass
    return snapshot


def build_mount_path_regex(volumes):
    """Compile a single regex matching any container mount prefix and return overlap size."""
    mount_prefixes = {r'/data/mnt_\d+/', r'/workspace/'}
    literal_lengths = [32]
    for bind_info in (volumes or {}).values():
        bp = bind_info['bind'] if isinstance(bind_info, dict) else bind_info
        bp_clean = str(bp or '').strip().rstrip('/')
        if not bp_clean:
            continue
        mount_prefixes.add(re.escape(bp_clean) + r'/')
        literal_lengths.append(len(bp_clean) + 1)
    ordered = sorted(mount_prefixes, key=len, reverse=True)
    return re.compile('|'.join(ordered)), max(literal_lengths)


def _file_contains_mount_path(fpath, file_size, path_strip_re, overlap):
    """Check whether a file contains mount prefixes without loading large files into RAM."""
    if file_size <= 0:
        return False
    if file_size > MAX_FULL_SCAN_BYTES:
        with open(fpath, 'rb') as bf:
            head = bf.read(LARGE_FILE_HEAD_PROBE_BYTES).decode('utf-8', errors='replace')
        return bool(path_strip_re.search(head))

    tail = ''
    with open(fpath, 'r', encoding='utf-8', errors='replace', newline='') as rf:
        while True:
            chunk = rf.read(STREAM_CHUNK_CHARS)
            if not chunk:
                break
            window = tail + chunk
            if path_strip_re.search(window):
                return True
            tail = window[-overlap:] if overlap > 0 else ''
    return False


def _strip_file_streaming_atomic(fpath, path_strip_re):
    """Stream line-by-line into a sibling temp file and atomically replace original."""
    parent = os.path.dirname(fpath)
    base = os.path.basename(fpath)
    tmp_path = os.path.join(parent, f'.{base}.pgtmp.{uuid.uuid4().hex[:8]}')
    try:
        with open(fpath, 'r', encoding='utf-8', errors='replace', newline='') as rf, \
             open(tmp_path, 'w', encoding='utf-8', newline='') as wf:
            for line in rf:
                wf.write(path_strip_re.sub('', line))
        os.replace(tmp_path, fpath)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def strip_mount_paths_in_outputs(host_out_dir, volumes, pre_snapshot=None, log_fn=None):
    """Strip internal container mount prefixes from new/modified text outputs."""
    if not host_out_dir or not os.path.isdir(host_out_dir):
        return []
    path_strip_re, overlap = build_mount_path_regex(volumes)
    cleaned_files = []
    try:
        with os.scandir(host_out_dir) as it:
            entries = list(it)
    except OSError as exc:
        if log_fn:
            log_fn(f"[WARN] Post-processing path cleanup failed: {exc}")
        return cleaned_files

    for entry in entries:
        fname = entry.name
        if '.pgtmp.' in fname or fname.endswith('.primigenius.log') or SYSTEM_LOG_RE.fullmatch(fname):
            continue
        try:
            if not entry.is_file(follow_symlinks=False):
                continue
            fext = os.path.splitext(fname)[1].lower()
            if fext in SKIP_EXTS or fext not in TEXT_EXTS:
                continue
            st = entry.stat(follow_symlinks=False)
            sig = (st.st_mtime_ns, st.st_size)
            if pre_snapshot is not None and pre_snapshot.get(fname) == sig:
                continue
            fpath = entry.path
            if _file_contains_mount_path(fpath, st.st_size, path_strip_re, overlap):
                _strip_file_streaming_atomic(fpath, path_strip_re)
                cleaned_files.append(fname)
                if log_fn:
                    log_fn(f"[SYSTEM] Stripped Docker mount paths from: {fname}")
        except Exception as strip_err:
            if log_fn:
                log_fn(f"[WARN] Path stripping failed for {fname}: {strip_err}")
    return cleaned_files
