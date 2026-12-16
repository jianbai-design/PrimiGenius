"""Native WSL2 ext4 I/O acceleration for read-heavy R libraries and container scratch."""

import hashlib
import os
import re
import shlex
import struct
import subprocess
import tarfile
import threading
import time

WSL_ACCEL_ROOT = '/var/lib/primigenius'
CONTAINER_SCRATCH_DIR = '/tmp/pg_scratch'

_MIN_RLIBS_MIRROR_FREE_KB = 2 * 1024 * 1024   # 2 GiB safety headroom
_MIN_SCRATCH_FREE_KB = 1 * 1024 * 1024        # 1 GiB safety headroom
_STALE_SCRATCH_MINUTES = 24 * 60
_SCRATCH_SPACE_TTL = 60.0

_SWEEP_LOCK = threading.Lock()
_SWEPT_IDENTITIES = set()
_SCRATCH_SPACE_LOCK = threading.Lock()
_SCRATCH_SPACE_CACHE = {}


def _subprocess_hidden_kwargs():
    if os.name != 'nt':
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    return {
        'creationflags': 0x08000000 | 0x00000200,
        'startupinfo': si,
    }


def _is_safe_pkg_name(name):
    return (
        isinstance(name, str)
        and bool(name)
        and name not in ('.', '..')
        and not name.startswith(('00LOCK', '.'))
        and '/' not in name
        and '\\' not in name
        and '\x00' not in name
    )


def _read_wsl_lx_symlink(path):
    """Read a WSL IO_REPARSE_TAG_LX_SYMLINK target on Windows NTFS, or return None."""
    if os.name != 'nt':
        return None
    try:
        import ctypes
        from ctypes import wintypes
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.CreateFileW(
            path,
            0,
            0x7,         # FILE_SHARE_READ | WRITE | DELETE
            None,
            3,           # OPEN_EXISTING
            0x02200000,  # FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT
            None,
        )
        invalid = wintypes.HANDLE(-1).value
        if handle == invalid:
            return None
        try:
            buf = ctypes.create_string_buffer(16384)
            bytes_ret = wintypes.DWORD(0)
            ok = kernel32.DeviceIoControl(
                handle, 0x000900A8, None, 0, buf, len(buf), ctypes.byref(bytes_ret), None
            )
            if not ok or bytes_ret.value < 12:
                return None
            raw = buf.raw[:bytes_ret.value]
            tag, data_len, _ = struct.unpack_from('<IHH', raw, 0)
            if tag == 0xA000001D:  # IO_REPARSE_TAG_LX_SYMLINK
                return raw[12:8 + data_len].decode('utf-8', errors='strict')
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return None
    return None


def _env_flag(name):
    return os.environ.get(name, '').strip().lower() in ('1', 'true', 'yes', 'on')


def _is_windows_drive_path(path):
    return (
        isinstance(path, str)
        and len(path) >= 3
        and path[0].isalpha()
        and path[1] == ':'
        and path[2] in ('/', '\\')
    )


def _is_live_wsl_client(mgr, client):
    """Return True only for a real, ready, in-process Windows/WSL runtime client."""
    if os.name != 'nt' or mgr is None or client is None:
        return False
    if getattr(mgr, '_api_client', None) is not client:
        return False
    runtime = getattr(mgr, 'runtime', None)
    if not getattr(runtime, 'identity', None):
        return False
    if not callable(getattr(mgr, 'is_engine_ready', None)) or not mgr.is_engine_ready():
        return False
    if not callable(getattr(mgr, '_run_wsl', None)) or not callable(getattr(mgr, 'host_path_to_wsl', None)):
        return False
    return True


def _safe_segment(value, default='default', limit=64):
    cleaned = re.sub(r'[^a-zA-Z0-9_.-]', '_', str(value or '')).strip('._-')
    return (cleaned or default)[:limit]


def scan_host_r_libs(host_r_libs_dir):
    """Scan installed host R packages, returning ({pkg: (mtime_s, size)}, sha256_fp)."""
    if not host_r_libs_dir or not os.path.isdir(host_r_libs_dir):
        return {}, ''
    pkg_map = {}
    entries = []
    try:
        with os.scandir(host_r_libs_dir) as it:
            for entry in it:
                name = entry.name
                if not _is_safe_pkg_name(name):
                    continue
                try:
                    if not entry.is_dir():
                        continue
                    desc_stat = os.stat(os.path.join(entry.path, 'DESCRIPTION'))
                    pkg_map[name] = (int(desc_stat.st_mtime), desc_stat.st_size)
                    entries.append(f'{name}:{desc_stat.st_mtime_ns}:{desc_stat.st_size}')
                except OSError:
                    continue
    except OSError:
        return {}, ''
    if not entries:
        return {}, ''
    entries.sort()
    digest = hashlib.sha256('\n'.join(entries).encode('utf-8')).hexdigest()
    return pkg_map, digest


def compute_r_libs_fingerprint(host_r_libs_dir):
    """Compute a fast deterministic fingerprint from package DESCRIPTION stat metadata."""
    pkg_map, digest = scan_host_r_libs(host_r_libs_dir)
    return len(pkg_map), digest


def build_r_libs_sync_script(wsl_src, mirror_dir, fingerprint):
    """Build POSIX shell script to check/sync host R library onto WSL ext4."""
    q_src = shlex.quote(wsl_src)
    q_dst = shlex.quote(mirror_dir)
    q_fp = shlex.quote(fingerprint)
    q_root = shlex.quote(WSL_ACCEL_ROOT)
    return (
        'set -eu\n'
        f'SRC={q_src}\n'
        f'DST={q_dst}\n'
        f'FP={q_fp}\n'
        'FP_FILE="$DST/.primigenius_sync_fingerprint"\n'
        'if [ -f "$FP_FILE" ] && [ "$(cat "$FP_FILE" 2>/dev/null || true)" = "$FP" ]; then\n'
        '  echo CACHE_HIT\n'
        '  exit 0\n'
        'fi\n'
        f'BASE_CHECK={q_root}\n'
        '[ -d "$BASE_CHECK" ] || BASE_CHECK="/"\n'
        'AVAIL_KB=$(LC_ALL=C df -Pk "$BASE_CHECK" | awk \'NR==2 {print $4}\')\n'
        f'if [ -n "$AVAIL_KB" ] && [ "$AVAIL_KB" -lt {_MIN_RLIBS_MIRROR_FREE_KB} ] 2>/dev/null; then\n'
        '  echo LOW_SPACE\n'
        '  exit 0\n'
        'fi\n'
        'mkdir -p "$DST"\n'
        'rm -rf "$DST"/.tmp_* 2>/dev/null || true\n'
        'if command -v rsync >/dev/null 2>&1; then\n'
        '  rsync -a --delete --exclude="00LOCK*" --exclude=".*" --exclude=".primigenius_sync_fingerprint*" "$SRC/" "$DST/"\n'
        'else\n'
        '  for d in "$DST"/*; do\n'
        '    [ -d "$d" ] || continue\n'
        '    b=$(basename "$d")\n'
        '    if [ ! -d "$SRC/$b" ]; then\n'
        '      rm -rf "$d"\n'
        '    fi\n'
        '  done\n'
        '  for s in "$SRC"/*; do\n'
        '    [ -d "$s" ] || continue\n'
        '    b=$(basename "$s")\n'
        '    case "$b" in 00LOCK*|.*) continue ;; esac\n'
        '    [ -f "$s/DESCRIPTION" ] || continue\n'
        '    ssig=$(stat -c "%Y:%s" "$s/DESCRIPTION" 2>/dev/null || echo "")\n'
        '    dsig=$(stat -c "%Y:%s" "$DST/$b/DESCRIPTION" 2>/dev/null || echo "")\n'
        '    if [ -z "$ssig" ] || [ "$ssig" != "$dsig" ]; then\n'
        '      tmp="$DST/.tmp_${b}_$$"\n'
        '      rm -rf "$tmp"\n'
        '      cp -a "$s" "$tmp"\n'
        '      rm -rf "$DST/$b"\n'
        '      mv "$tmp" "$DST/$b"\n'
        '    fi\n'
        '  done\n'
        'fi\n'
        'printf "%s" "$FP" > "$FP_FILE.tmp"\n'
        'mv "$FP_FILE.tmp" "$FP_FILE"\n'
        'echo CACHE_SYNCED\n'
    )


def _probe_wsl_mirror_hit(mgr, mirror_dir, fp):
    """Quickly verify whether the WSL ext4 mirror fingerprint already matches."""
    q_dst = shlex.quote(mirror_dir)
    q_fp = shlex.quote(fp)
    cmd = (
        f'DST={q_dst}\n'
        'FP_FILE="$DST/.primigenius_sync_fingerprint"\n'
        f'if [ ! -f "$DST/.sync_incomplete" ] && [ -f "$FP_FILE" ] && [ "$(cat "$FP_FILE" 2>/dev/null || true)" = {q_fp} ]; then\n'
        '  echo CACHE_HIT\n'
        'fi\n'
    )
    try:
        res = mgr._run_wsl(cmd, timeout=5)
        stdout = (getattr(res, 'stdout', '') or '') if res is not None else ''
        return bool(res is not None and res.returncode == 0 and 'CACHE_HIT' in stdout)
    except Exception:
        return False


def _sync_r_libs_tar_pipe(mgr, host_r_libs_dir, mirror_dir, pkg_map, fp):
    """Differential-sync host R packages into WSL ext4 by streaming a tar pipe over stdin."""
    t_start = time.monotonic()
    q_dst = shlex.quote(mirror_dir)
    q_fp = shlex.quote(fp)
    q_root = shlex.quote(WSL_ACCEL_ROOT)
    prep_script = (
        'set -eu\n'
        f'DST={q_dst}\n'
        f'FP={q_fp}\n'
        'FP_FILE="$DST/.primigenius_sync_fingerprint"\n'
        'if [ ! -f "$DST/.sync_incomplete" ] && [ -f "$FP_FILE" ] && [ "$(cat "$FP_FILE" 2>/dev/null || true)" = "$FP" ]; then\n'
        '  echo CACHE_HIT\n'
        '  exit 0\n'
        'fi\n'
        f'BASE_CHECK={q_root}\n'
        '[ -d "$BASE_CHECK" ] || BASE_CHECK="/"\n'
        'AVAIL_KB=$(LC_ALL=C df -Pk "$BASE_CHECK" | awk \'NR==2 {print $4}\')\n'
        f'if [ -n "$AVAIL_KB" ] && [ "$AVAIL_KB" -lt {_MIN_RLIBS_MIRROR_FREE_KB} ] 2>/dev/null; then\n'
        '  echo LOW_SPACE\n'
        '  exit 0\n'
        'fi\n'
        'if [ -f "$DST/.sync_incomplete" ]; then\n'
        '  rm -rf "$DST"\n'
        'fi\n'
        'mkdir -p "$DST"\n'
        'rm -rf "$DST"/.tmp_* 2>/dev/null || true\n'
        'for d in "$DST"/*; do\n'
        '  [ -d "$d" ] || continue\n'
        '  b=${d##*/}\n'
        '  if [ -f "$d/DESCRIPTION" ]; then\n'
        '    sig=$(stat -c "%Y\\t%s" "$d/DESCRIPTION" 2>/dev/null || true)\n'
        '    if [ -n "$sig" ]; then\n'
        '      printf "PKG\\t%s\\t%s\\n" "$b" "$sig"\n'
        '      continue\n'
        '    fi\n'
        '  fi\n'
        '  printf "PKG\\t%s\\t-1\\t-1\\n" "$b"\n'
        'done\n'
    )
    res = mgr._run_wsl(prep_script, timeout=20)
    if res is None or res.returncode != 0:
        detail = ((getattr(res, 'stderr', '') or getattr(res, 'stdout', '')) if res is not None else 'timeout').strip()
        return 'FAILED', 0, time.monotonic() - t_start, detail or 'prep failed'

    stdout = getattr(res, 'stdout', '') or ''
    if 'CACHE_HIT' in stdout:
        return 'CACHE_HIT', 0, time.monotonic() - t_start, ''
    if 'LOW_SPACE' in stdout:
        return 'LOW_SPACE', 0, time.monotonic() - t_start, ''

    existing = {}
    for line in stdout.splitlines():
        if not line.startswith('PKG\t'):
            continue
        parts = line.split('\t')
        if len(parts) != 4:
            continue
        _, name, mtime_s, size_s = parts
        if not _is_safe_pkg_name(name):
            continue
        try:
            existing[name] = (int(mtime_s), int(size_s))
        except ValueError:
            existing[name] = (-1, -1)

    to_delete = [name for name in existing if name not in pkg_map and _is_safe_pkg_name(name)]
    to_copy = [name for name, sig in pkg_map.items() if existing.get(name) != sig and _is_safe_pkg_name(name)]
    to_remove = sorted(set(to_delete) | {name for name in to_copy if name in existing})

    pre_mut = f'set -eu\nDST={q_dst}\nrm -f "$DST/.primigenius_sync_fingerprint"\n'
    if to_copy:
        pre_mut += 'touch "$DST/.sync_incomplete"\n'
    res_pre = mgr._run_wsl(pre_mut, timeout=15)
    if res_pre is None or res_pre.returncode != 0:
        return 'FAILED', 0, time.monotonic() - t_start, 'failed to prepare mirror state'

    if to_remove:
        for idx in range(0, len(to_remove), 150):
            chunk = to_remove[idx:idx + 150]
            rm_targets = ' '.join(shlex.quote(f'{mirror_dir}/{name}') for name in chunk)
            rm_res = mgr._run_wsl(f'rm -rf -- {rm_targets}', timeout=60)
            if rm_res is None or rm_res.returncode != 0:
                return 'FAILED', 0, time.monotonic() - t_start, 'failed to remove stale packages'

    if to_copy:
        distro = str(getattr(mgr, 'wsl_distro_name', '') or '')
        if not distro:
            return 'FAILED', 0, time.monotonic() - t_start, 'missing wsl distro name'
        tar_cmd = [
            'wsl', '-d', distro, '-u', 'root', '--exec', '/bin/bash', '-c',
            f'set -eu; mkdir -p {q_dst}; tar --no-same-owner -xf - -C {q_dst}'
        ]
        proc = subprocess.Popen(
            tar_cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            **_subprocess_hidden_kwargs(),
        )
        out_chunks = []
        err_chunks = []

        def _drain(stream, bucket):
            try:
                while True:
                    chunk = stream.read(8192)
                    if not chunk:
                        break
                    bucket.append(chunk)
            except Exception:
                pass

        t_out = threading.Thread(target=_drain, args=(proc.stdout, out_chunks), daemon=True)
        t_err = threading.Thread(target=_drain, args=(proc.stderr, err_chunks), daemon=True)
        t_out.start()
        t_err.start()

        stream_err = None
        try:
            with tarfile.open(fileobj=proc.stdin, mode='w|', format=tarfile.PAX_FORMAT) as tf:
                for pkg_name in sorted(to_copy):
                    pkg_root = os.path.join(host_r_libs_dir, pkg_name)
                    if not os.path.isdir(pkg_root):
                        continue
                    for root, dirs, files in os.walk(pkg_root):
                        dirs.sort()
                        files.sort()
                        rel_dir = os.path.relpath(root, host_r_libs_dir).replace('\\', '/')
                        ti_dir = tf.gettarinfo(root, arcname=rel_dir)
                        ti_dir.mtime = int(ti_dir.mtime)
                        ti_dir.uid = 0
                        ti_dir.gid = 0
                        ti_dir.uname = 'root'
                        ti_dir.gname = 'root'
                        ti_dir.mode = 0o755
                        tf.addfile(ti_dir)
                        for fname in files:
                            fpath = os.path.join(root, fname)
                            rel_file = f'{rel_dir}/{fname}'
                            try:
                                ti = tf.gettarinfo(fpath, arcname=rel_file)
                            except OSError:
                                continue
                            ti.mtime = int(ti.mtime)
                            ti.uid = 0
                            ti.gid = 0
                            ti.uname = 'root'
                            ti.gname = 'root'
                            if ti.isreg():
                                lx_target = None
                                try:
                                    st = os.lstat(fpath)
                                    if getattr(st, 'st_file_attributes', 0) & 0x400:
                                        lx_target = _read_wsl_lx_symlink(fpath)
                                except OSError:
                                    lx_target = _read_wsl_lx_symlink(fpath)
                                if lx_target is not None:
                                    ti.type = tarfile.SYMTYPE
                                    ti.linkname = lx_target
                                    ti.size = 0
                                    ti.mode = 0o777
                                    tf.addfile(ti)
                                else:
                                    with open(fpath, 'rb') as fh:
                                        tf.addfile(ti, fh)
                            elif ti.issym() or ti.isdir():
                                tf.addfile(ti)
        except Exception as exc:
            stream_err = str(exc)
        finally:
            try:
                if proc.stdin and not proc.stdin.closed:
                    proc.stdin.close()
            except Exception:
                pass

        try:
            rc = proc.wait(timeout=300)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
            t_out.join(timeout=2)
            t_err.join(timeout=2)
            return 'FAILED', 0, time.monotonic() - t_start, 'tar stream timed out'
        t_out.join(timeout=5)
        t_err.join(timeout=5)
        if stream_err or rc != 0:
            err_msg = stream_err or b''.join(err_chunks).decode('utf-8', errors='replace').strip() or f'tar exited with {rc}'
            return 'FAILED', 0, time.monotonic() - t_start, err_msg

    commit_script = (
        'set -eu\n'
        f'DST={q_dst}\n'
        'rm -f "$DST/.sync_incomplete"\n'
        f'printf "%s" {q_fp} > "$DST/.primigenius_sync_fingerprint.tmp"\n'
        'mv "$DST/.primigenius_sync_fingerprint.tmp" "$DST/.primigenius_sync_fingerprint"\n'
    )
    res_commit = mgr._run_wsl(commit_script, timeout=15)
    if res_commit is None or res_commit.returncode != 0:
        return 'FAILED', 0, time.monotonic() - t_start, 'failed to write sync fingerprint'
    return 'CACHE_SYNCED', len(to_copy), time.monotonic() - t_start, ''


class WslRLibsAccelerator:
    """Maintains an incremental non-blocking WSL ext4 mirror of host R_LIBS_DIR."""

    def __init__(self):
        self._state_lock = threading.Lock()
        self._sync_lock = threading.Lock()
        self._last_synced = None
        self._generation = 0
        self._sync_in_progress = False
        self._sync_thread = None

    def invalidate(self):
        with self._state_lock:
            self._last_synced = None
            self._generation += 1

    def _mirror_target(self, mgr, host_r_libs_dir):
        identity = _safe_segment(mgr.runtime.identity, default='default', limit=48)
        safe_dir = _safe_segment(os.path.basename(os.path.normpath(host_r_libs_dir)), default='r_libs', limit=64)
        mirror_dir = f'{WSL_ACCEL_ROOT}/r_libs_mirror/{identity}/{safe_dir}'
        distro = str(getattr(mgr, 'wsl_distro_name', '') or '')
        return distro, mirror_dir

    def warm_async(self, mgr, client, host_r_libs_dir, log_fn=None):
        """Start background differential tar-pipe sync if needed; never blocks caller."""
        if _env_flag('PRIMIGENIUS_DISABLE_WSL_RLIBS_CACHE'):
            return False
        if not _is_live_wsl_client(mgr, client) or not _is_windows_drive_path(host_r_libs_dir):
            return False
        pkg_map, fp = scan_host_r_libs(host_r_libs_dir)
        if not pkg_map or not fp:
            return False
        distro, mirror_dir = self._mirror_target(mgr, host_r_libs_dir)
        cache_key = (distro, mirror_dir, fp)

        with self._state_lock:
            if self._last_synced == cache_key or self._sync_in_progress:
                return False
            self._sync_in_progress = True
            start_gen = self._generation

        def _worker():
            try:
                with self._sync_lock:
                    status, synced_count, elapsed_s, detail = _sync_r_libs_tar_pipe(
                        mgr, host_r_libs_dir, mirror_dir, pkg_map, fp
                    )
                if status in ('CACHE_HIT', 'CACHE_SYNCED'):
                    with self._state_lock:
                        if self._generation == start_gen:
                            self._last_synced = cache_key
                    if status == 'CACHE_SYNCED' and log_fn:
                        log_fn(
                            f'[R-DOCKER] WSL ext4 R library cache ready '
                            f'({len(pkg_map)} packages, synced {synced_count} in {elapsed_s:.2f}s)'
                        )
                elif status == 'LOW_SPACE' and log_fn:
                    log_fn('[WARN] WSL ext4 free space below 2 GiB; using direct host R library mount')
                elif status == 'FAILED' and log_fn:
                    log_fn(f'[WARN] WSL R library mirror skipped ({detail}); using host mount')
            except Exception as exc:
                if log_fn:
                    log_fn(f'[WARN] WSL R library mirror failed ({exc}); using host mount')
            finally:
                with self._state_lock:
                    self._sync_in_progress = False

        t = threading.Thread(target=_worker, name='wsl-rlibs-sync', daemon=True)
        with self._state_lock:
            self._sync_thread = t
        t.start()
        return True

    def resolve_read_mount(self, mgr, client, host_r_libs_dir, log_fn=None):
        """Return (source_path, read_only) for /r_libs immediately without blocking."""
        if _env_flag('PRIMIGENIUS_DISABLE_WSL_RLIBS_CACHE'):
            return host_r_libs_dir, False
        if not _is_live_wsl_client(mgr, client) or not _is_windows_drive_path(host_r_libs_dir):
            return host_r_libs_dir, False

        pkg_map, fp = scan_host_r_libs(host_r_libs_dir)
        if not pkg_map or not fp:
            return host_r_libs_dir, False

        distro, mirror_dir = self._mirror_target(mgr, host_r_libs_dir)
        cache_key = (distro, mirror_dir, fp)

        with self._state_lock:
            if self._last_synced == cache_key:
                return mirror_dir, True
            warming = self._sync_in_progress
            probe_gen = self._generation

        if warming:
            if log_fn:
                log_fn('[R-DOCKER] WSL ext4 R library cache warming in background; using host mount for this run')
            return host_r_libs_dir, False

        if _probe_wsl_mirror_hit(mgr, mirror_dir, fp):
            with self._state_lock:
                if self._generation == probe_gen:
                    self._last_synced = cache_key
            return mirror_dir, True

        self.warm_async(mgr, client, host_r_libs_dir, log_fn=log_fn)
        if log_fn:
            log_fn('[R-DOCKER] WSL ext4 R library cache warming in background; using host mount for this run')
        return host_r_libs_dir, False


def _sweep_stale_scratch_once(mgr, identity):
    key = (str(getattr(mgr, 'wsl_distro_name', '') or ''), identity)
    with _SWEEP_LOCK:
        if key in _SWEPT_IDENTITIES:
            return
        _SWEPT_IDENTITIES.add(key)
    scratch_root = f'{WSL_ACCEL_ROOT}/scratch/{identity}'

    def _worker():
        try:
            cmd = (
                f'if [ -d {shlex.quote(scratch_root)} ]; then '
                f'find {shlex.quote(scratch_root)} -mindepth 1 -maxdepth 1 -type d -mmin +{_STALE_SCRATCH_MINUTES} -exec rm -rf {{}} +; '
                'fi'
            )
            mgr._run_wsl(cmd, timeout=20)
        except Exception:
            pass

    threading.Thread(target=_worker, name='wsl-scratch-sweep', daemon=True).start()


def prepare_container_scratch(mgr, client, run_tag, log_fn=None):
    """Create a per-run WSL ext4 scratch directory for fast container TMPDIR I/O."""
    if _env_flag('PRIMIGENIUS_DISABLE_WSL_SCRATCH'):
        return None
    if not _is_live_wsl_client(mgr, client):
        return None
    identity = _safe_segment(mgr.runtime.identity, default='default', limit=48)
    safe_tag = _safe_segment(run_tag, default='run', limit=48)
    scratch_path = f'{WSL_ACCEL_ROOT}/scratch/{identity}/{safe_tag}'
    _sweep_stale_scratch_once(mgr, identity)

    distro = str(getattr(mgr, 'wsl_distro_name', '') or '')
    space_key = (distro, identity)
    now = time.monotonic()
    with _SCRATCH_SPACE_LOCK:
        cached = _SCRATCH_SPACE_CACHE.get(space_key)
    skip_df = False
    if cached is not None and now - cached[0] < _SCRATCH_SPACE_TTL:
        if not cached[1]:
            return None
        skip_df = True

    if skip_df:
        cmd = (
            'set -eu\n'
            f'DIR={shlex.quote(scratch_path)}\n'
            'mkdir -p "$DIR"\n'
            'chmod 1777 "$DIR"\n'
            'echo SCRATCH_READY\n'
        )
    else:
        cmd = (
            'set -eu\n'
            f'BASE_CHECK={shlex.quote(WSL_ACCEL_ROOT)}\n'
            '[ -d "$BASE_CHECK" ] || BASE_CHECK="/"\n'
            'AVAIL_KB=$(LC_ALL=C df -Pk "$BASE_CHECK" | awk \'NR==2 {print $4}\')\n'
            f'if [ -n "$AVAIL_KB" ] && [ "$AVAIL_KB" -lt {_MIN_SCRATCH_FREE_KB} ] 2>/dev/null; then\n'
            '  echo LOW_SPACE\n'
            '  exit 0\n'
            'fi\n'
            f'DIR={shlex.quote(scratch_path)}\n'
            'mkdir -p "$DIR"\n'
            'chmod 1777 "$DIR"\n'
            'echo SCRATCH_READY\n'
        )
    try:
        res = mgr._run_wsl(cmd, timeout=15)
        stdout = (getattr(res, 'stdout', '') or '') if res is not None else ''
        if res is not None and res.returncode == 0:
            if 'LOW_SPACE' in stdout:
                with _SCRATCH_SPACE_LOCK:
                    _SCRATCH_SPACE_CACHE[space_key] = (time.monotonic(), False)
                return None
            if 'SCRATCH_READY' in stdout:
                if not skip_df:
                    with _SCRATCH_SPACE_LOCK:
                        _SCRATCH_SPACE_CACHE[space_key] = (time.monotonic(), True)
                return scratch_path
    except Exception as exc:
        if log_fn:
            log_fn(f'[WARN] Could not prepare WSL scratch dir: {exc}')
    return None


def apply_scratch_env(env):
    """Populate TMPDIR/TEMP/TMP/PRIMIGENIUS_SCRATCH_DIR without overwriting plugin values."""
    if not isinstance(env, dict):
        return env
    for key in ('TMPDIR', 'TEMP', 'TMP', 'PRIMIGENIUS_SCRATCH_DIR'):
        env.setdefault(key, CONTAINER_SCRATCH_DIR)
    return env


def cleanup_container_scratch(mgr, scratch_path):
    """Safely remove a per-run WSL ext4 scratch directory."""
    if not scratch_path or mgr is None or not callable(getattr(mgr, '_run_wsl', None)):
        return
    runtime = getattr(mgr, 'runtime', None)
    identity = _safe_segment(getattr(runtime, 'identity', None), default='default', limit=48)
    expected_prefix = f'{WSL_ACCEL_ROOT}/scratch/{identity}/'
    if not isinstance(scratch_path, str) or not scratch_path.startswith(expected_prefix):
        return
    tail = scratch_path[len(expected_prefix):]
    if not tail or '/' in tail or tail in ('.', '..'):
        return
    try:
        mgr._run_wsl(f'rm -rf {shlex.quote(scratch_path)}', timeout=15)
    except Exception:
        pass
