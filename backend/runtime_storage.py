"""Space diagnostics and maintenance for the application's selected WSL runtime."""

import ctypes
from ctypes import wintypes
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import time
from uuid import UUID

from runtime_selection import _host_path, read_registrations


PRUNE_AGE_DAYS = 7
GIB = 1024 ** 3
INACTIVE_STATES = {'configured', 'created', 'exited', 'stopped', 'dead'}
PROTECTED_R_LABEL = 'org.primigenius.r-version'
_SHARING_ERRORS = {32, 33}  # ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
_ACCESS_ERRORS = {5, 1314}  # ERROR_ACCESS_DENIED, ERROR_PRIVILEGE_NOT_HELD


class StorageBusy(RuntimeError):
    pass


def registered_disk(manager):
    entries = read_registrations()
    name = manager.wsl_distro_name.casefold()
    matches = [entry for entry in entries if str(entry['name']).casefold() == name]
    if len(matches) != 1:
        raise RuntimeError('A unique WSL registration could not be verified')
    entry = matches[0]
    filename = entry['disk_name']
    if (entry['version'] != 2 or not entry['base'] or not os.path.isabs(entry['base'])
            or not isinstance(filename, str) or Path(filename).name != filename
            or Path(filename).suffix.lower() != '.vhdx' or ':' in filename):
        raise RuntimeError('The WSL registration does not identify a valid VHDX')
    disk = (Path(_host_path(entry['base'])) / filename).resolve(strict=True)
    root = Path(manager.podman_data_dir).resolve(strict=True)
    if not disk.is_relative_to(root) or not disk.is_file() or disk.stat().st_nlink != 1:
        raise RuntimeError('The registered VHDX must be a single file in the runtime data directory')
    for other in entries:
        if other is entry or not other['base'] or not other['disk_name']:
            continue
        candidate = Path(_host_path(other['base'])) / other['disk_name']
        if candidate.exists() and disk.samefile(candidate):
            raise RuntimeError('Another WSL distribution uses the same VHDX')
    return disk


def allocated_bytes(disk):
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    get_size = kernel.GetCompressedFileSizeW
    get_size.argtypes = (wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD))
    get_size.restype = wintypes.DWORD
    high = wintypes.DWORD()
    ctypes.set_last_error(0)
    low = get_size(os.fspath(disk), ctypes.byref(high))
    error = ctypes.get_last_error()
    if low == 0xffffffff and error:
        raise ctypes.WinError(error)
    return (high.value << 32) | low


def is_sparse_file(disk):
    if os.name != 'nt':
        return None
    try:
        attrs = getattr(os.stat(disk), 'st_file_attributes', None)
        if attrs is None:
            return None
        return bool(attrs & stat.FILE_ATTRIBUTE_SPARSE_FILE)
    except OSError:
        return None


def _compact_disk_once(disk):
    class StorageType(ctypes.Structure):
        _fields_ = [('device', wintypes.ULONG), ('vendor', ctypes.c_ubyte * 16)]

    library = ctypes.WinDLL('virtdisk', use_last_error=True)
    disk_type = StorageType(3, (ctypes.c_ubyte * 16).from_buffer_copy(
        UUID('ec984aec-a0f9-47e9-901f-71415a66345b').bytes_le))
    library.OpenVirtualDisk.argtypes = (ctypes.POINTER(StorageType), wintypes.LPCWSTR,
                                       wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                                       ctypes.POINTER(wintypes.HANDLE))
    library.CompactVirtualDisk.argtypes = (wintypes.HANDLE, wintypes.DWORD,
                                          ctypes.c_void_p, ctypes.c_void_p)
    library.OpenVirtualDisk.restype = library.CompactVirtualDisk.restype = wintypes.DWORD
    close = ctypes.WinDLL('kernel32').CloseHandle
    close.argtypes = (wintypes.HANDLE,)
    close.restype = wintypes.BOOL
    handle = wintypes.HANDLE()
    # VIRTUAL_DISK_ACCESS_METAOPS opens the detached disk for offline compaction.
    code = library.OpenVirtualDisk(ctypes.byref(disk_type), os.fspath(disk),
                                   0x00200000, 0, None, ctypes.byref(handle))
    if code:
        raise ctypes.WinError(code)
    try:
        code = library.CompactVirtualDisk(handle, 0, None, None)
        if code:
            raise ctypes.WinError(code)
    finally:
        close(handle)


def _compact_disk(disk, *, retries=20, delay=0.5):
    """Compact an offline VHDX, retrying briefly while WSL finishes detaching it."""
    attempts = max(1, int(retries))
    for attempt in range(attempts):
        try:
            _compact_disk_once(disk)
            return
        except OSError as exc:
            if getattr(exc, 'winerror', None) in _SHARING_ERRORS and attempt + 1 < attempts:
                time.sleep(delay)
                continue
            raise


def _compact_disk_elevated(manager):
    """Fallback for standard Windows sessions when virtdisk requires UAC elevation."""
    from podman_manager import _run_elevated_windows_command

    channel = str(getattr(manager, 'runtime_channel', '') or '').strip().lower()
    args = []
    if not getattr(sys, 'frozen', False):
        args.append(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'app.py'))
    args.append('--compact-vhdx')
    if channel in ('stable', 'dev'):
        args.extend(['--channel', channel])
    exit_code = _run_elevated_windows_command(sys.executable, args, timeout=1800)
    if exit_code is None:
        raise RuntimeError('VHDX compaction requires administrator permission (UAC was cancelled or timed out)')
    if exit_code != 0:
        raise RuntimeError(f'Elevated VHDX compaction failed (exit code {exit_code})')


def compact_registered_disk_cli(install_dir, channel=''):
    """Narrowly scoped elevated entrypoint: re-verifies registration before compacting."""
    if os.name != 'nt':
        return 1
    if channel in ('stable', 'dev'):
        os.environ['PRIMIGENIUS_CHANNEL'] = channel
    try:
        from podman_manager import PodmanManager
        manager = PodmanManager(app_install_dir=install_dir)
        disk = registered_disk(manager)
        _compact_disk(disk)
        return 0
    except Exception:
        return 1


def _checked(result, action):
    if result is None or result.returncode:
        detail = (getattr(result, 'stderr', '') or getattr(result, 'stdout', '') or '').strip()
        raise RuntimeError(f'{action}: {detail}' if detail else action)
    return result.stdout.strip()


def _libpod(manager, api_version, method, path, **kwargs):
    response, client = manager.runtime.request(method, f'/{api_version}/libpod/{path.lstrip("/")}', **kwargs)
    try:
        return response.json()
    finally:
        response.close()
        client.close()


def _system(manager, api_version, method, operation, **kwargs):
    return _libpod(manager, api_version, method, f'system/{operation}', **kwargs)


def _protected_image_ids(manager, api_version):
    try:
        rows = _libpod(manager, api_version, 'GET', 'images/json', timeout=10, params={
            'filters': json.dumps({'label': [PROTECTED_R_LABEL]}),
        }) or []
    except Exception:
        return set()
    ids = set()
    for row in rows:
        if not isinstance(row, dict):
            continue
        raw = str(row.get('Id') or row.get('ID') or '').strip()
        if raw:
            ids.add(raw)
            ids.add(raw.removeprefix('sha256:'))
    return ids


def _older_than(item, cutoff):
    try:
        return datetime.fromisoformat(item['Created']) < cutoff
    except (KeyError, ValueError, TypeError):
        return False


def _cutoff():
    return datetime.now(timezone.utc) - timedelta(days=PRUNE_AGE_DAYS)


def _int_value(mapping, key):
    try:
        return max(0, int((mapping or {}).get(key) or 0))
    except (TypeError, ValueError):
        return 0


def summarize_usage(report, cutoff, protected_image_ids=None):
    report = report or {}
    images = report.get('Images') or []
    containers = report.get('Containers') or []
    volumes = report.get('Volumes') or []
    protected = set()
    for image_id in (protected_image_ids or ()):
        raw = str(image_id or '').strip()
        if raw:
            protected.add(raw)
            protected.add(raw.removeprefix('sha256:'))

    def _is_protected(image_id):
        raw = str(image_id or '').strip()
        return bool(raw and (raw in protected or raw.removeprefix('sha256:') in protected))

    tagged = {image.get('ImageID') for image in images if (image.get('Tag') or '') not in ('', '<none>')}
    all_dangling = {
        image.get('ImageID'): image for image in images
        if image.get('ImageID')
        and image.get('ImageID') not in tagged
        and not (image.get('Containers') or 0)
        and not _is_protected(image.get('ImageID'))
    }
    candidates = {image_id: image for image_id, image in all_dangling.items() if _older_than(image, cutoff)}
    all_stopped = [item for item in containers if item.get('Status') in INACTIVE_STATES]
    stopped = [item for item in all_stopped if _older_than(item, cutoff)]
    return {
        'image_bytes': _int_value(report, 'ImagesSize'),
        'container_bytes': sum(_int_value(item, 'RWSize') for item in containers),
        'volume_bytes': sum(_int_value(item, 'Size') for item in volumes),
        'dangling_images': len(candidates),
        'stopped_containers': len(stopped),
        'candidate_bytes': (sum(_int_value(item, 'UniqueSize') for item in candidates.values())
                            + sum(_int_value(item, 'RWSize') for item in stopped)),
        'all_dangling_images': len(all_dangling),
        'all_stopped_containers': len(all_stopped),
        'all_candidate_bytes': (sum(_int_value(item, 'UniqueSize') for item in all_dangling.values())
                                + sum(_int_value(item, 'RWSize') for item in all_stopped)),
        'active_containers': sum(item.get('Status') not in INACTIVE_STATES for item in containers),
    }


def diagnose(manager, api_version, ready):
    data = {'ready': ready, 'prune_age_days': PRUNE_AGE_DAYS}
    if os.name == 'nt':
        try:
            disk = registered_disk(manager)
            data.update(
                vhdx_bytes=allocated_bytes(disk),
                host_free_bytes=shutil.disk_usage(disk.parent).free,
                sparse_enabled=is_sparse_file(disk),
            )
        except (OSError, RuntimeError) as exc:
            data['disk_error'] = str(exc)
    if ready:
        try:
            report = _system(manager, api_version, 'GET', 'df', timeout=30)
            protected = _protected_image_ids(manager, api_version)
            data.update(summarize_usage(report, _cutoff(), protected_image_ids=protected))
        except Exception as exc:
            data['usage_error'] = str(exc)
        if os.name == 'nt':
            try:
                result = manager._run_wsl('LC_ALL=C df -Pk /', timeout=10)
                used, free = _checked(result, 'Could not read WSL filesystem usage').splitlines()[-1].split()[2:4]
                data.update(wsl_used_bytes=int(used) * 1024, wsl_free_bytes=int(free) * 1024)
                if 'vhdx_bytes' in data:
                    data['compact_hint_bytes'] = max(0, data['vhdx_bytes'] - data['wsl_used_bytes'])
            except (ValueError, IndexError, RuntimeError) as exc:
                data['filesystem_error'] = str(exc)
    return data


def ensure_idle(manager):
    client = manager.get_podman_client()
    if client is None:
        raise StorageBusy('Start the runtime before running storage maintenance')
    if any(c.status not in INACTIVE_STATES for c in client.containers.list(all=True)):
        raise StorageBusy('Container activity detected. Wait for containers to finish')


def prune(manager, api_version, *, include_recent=False):
    filters = {'label!': [PROTECTED_R_LABEL]}
    if not include_recent:
        filters['until'] = [str(int(_cutoff().timestamp()))]
    report = _system(manager, api_version, 'POST', 'prune', timeout=1800, params={
        'filters': json.dumps(filters),
    }) or {}
    errors = []
    result = {'reclaimed_bytes': _int_value(report, 'ReclaimedSpace')}
    for key, field in (('containers', 'ContainerPruneReports'), ('images', 'ImagePruneReports'),
                       ('pods', 'PodPruneReport'), ('networks', 'NetworkPruneReports')):
        rows = report.get(field) or []
        failures = [row.get('Err') or row.get('Error') for row in rows if isinstance(row, dict)]
        result[key] = sum(not failure for failure in failures)
        errors.extend(str(failure) for failure in failures if failure)
    if errors:
        result['warning'] = '; '.join(errors)
    return result


def _running_other_wsl_distros(manager):
    """Return names of other running WSL distros, or None if state is indeterminate."""
    res = manager._run_host_command(['wsl', '--list', '--verbose'], timeout=10)
    if res is None or res.returncode != 0:
        return None
    own_name = str(getattr(manager, 'wsl_distro_name', '') or '').strip().casefold()
    others = []
    for line in (getattr(res, 'stdout', '') or '').splitlines():
        cleaned = line.replace('\x00', '').strip().lstrip('*').strip()
        if not cleaned:
            continue
        parts = cleaned.split()
        if len(parts) >= 3 and parts[-1] in ('1', '2') and parts[-2].casefold() == 'running':
            name = ' '.join(parts[:-2]).strip()
            if name and name.casefold() != own_name:
                others.append(name)
    return others


def _run_compact_with_elevation(manager, disk, *, retries=20, delay=0.5):
    try:
        _compact_disk(disk, retries=retries, delay=delay)
    except OSError as exc:
        if getattr(exc, 'winerror', None) in _ACCESS_ERRORS:
            _compact_disk_elevated(manager)
        else:
            raise


def _raise_disk_in_use(result, others, cause):
    result['code'] = 'wsl_disk_in_use'
    if others:
        result['running_distros'] = list(others)
        detail = ', '.join(others)
        raise RuntimeError(
            f'The WSL virtual disk is still in use (other running WSL distros: {detail}). '
            'Close other WSL sessions and try again.'
        ) from cause
    raise RuntimeError('The WSL virtual disk is still in use. Close other WSL sessions and try again.') from cause


def compact(manager):
    disk = registered_disk(manager)
    before = allocated_bytes(disk)
    # Check again immediately before detaching, after discard has completed.
    _checked(manager._run_wsl('sync && fstrim -v /', timeout=300), 'WSL discard failed')
    ensure_idle(manager)
    stopped = False
    result = {}
    try:
        stopped = True
        ok, message = manager.machine_stop()
        if not ok:
            raise RuntimeError(message)
        _checked(manager._run_host_command(['wsl', '--terminate', manager.wsl_distro_name], timeout=60),
                 'Could not terminate the runtime WSL distribution')
        if registered_disk(manager) != disk:
            raise RuntimeError('The runtime disk changed during maintenance')
        try:
            _run_compact_with_elevation(manager, disk, retries=4, delay=0.25)
        except OSError as exc:
            if getattr(exc, 'winerror', None) not in _SHARING_ERRORS:
                raise
            others = _running_other_wsl_distros(manager)
            if others != []:
                _raise_disk_in_use(result, others, exc)
            _checked(manager._run_host_command(['wsl', '--shutdown'], timeout=60),
                     'Could not shut down WSL to release the virtual disk')
            if registered_disk(manager) != disk:
                raise RuntimeError('The runtime disk changed during maintenance')
            try:
                _run_compact_with_elevation(manager, disk, retries=20, delay=0.5)
            except OSError as retry_exc:
                if getattr(retry_exc, 'winerror', None) in _SHARING_ERRORS:
                    _raise_disk_in_use(result, None, retry_exc)
                raise
        after = allocated_bytes(disk)
        result.update(vhdx_bytes=after, reclaimed_bytes=max(0, before - after))
    except Exception as exc:
        result['error'] = str(exc)
    finally:
        if stopped:
            # Restart the verified engine without running setup or changing disk registration.
            try:
                if not manager._start_wsl_podman_service(force=True):
                    raise RuntimeError(manager.runtime.last_error or 'Runtime restart failed')
            except Exception as exc:
                result['warning'] = f'Runtime restart failed: {exc}'
    return result


def _run_set_sparse(manager):
    cmd = ['wsl', '--manage', manager.wsl_distro_name, '--set-sparse', 'true']
    res = manager._run_host_command(cmd, timeout=120)
    detail = ((getattr(res, 'stderr', '') or getattr(res, 'stdout', '')) if res is not None else '').strip()
    if (res is None or res.returncode) and '--allow-unsafe' in detail:
        res = manager._run_host_command(cmd + ['--allow-unsafe'], timeout=120)
    return res


def enable_sparse(manager):
    """Enable WSL2 sparse VHDX mode so future trimmed blocks reclaim automatically."""
    disk = registered_disk(manager)
    before = allocated_bytes(disk)
    if is_sparse_file(disk):
        return {
            'sparse_enabled': True,
            'already_enabled': True,
            'vhdx_bytes': before,
            'reclaimed_bytes': 0,
        }
    ensure_idle(manager)
    stopped = False
    result = {}
    try:
        stopped = True
        ok, message = manager.machine_stop()
        if not ok:
            raise RuntimeError(message)
        _checked(manager._run_host_command(['wsl', '--terminate', manager.wsl_distro_name], timeout=60),
                 'Could not terminate the runtime WSL distribution')
        if registered_disk(manager) != disk:
            raise RuntimeError('The runtime disk changed during maintenance')
        res = _run_set_sparse(manager)
        if res is None or res.returncode:
            if _running_other_wsl_distros(manager) == []:
                _checked(manager._run_host_command(['wsl', '--shutdown'], timeout=60),
                         'Could not shut down WSL to release the virtual disk')
                if registered_disk(manager) != disk:
                    raise RuntimeError('The runtime disk changed during maintenance')
                res = _run_set_sparse(manager)
            _checked(res, 'Could not enable WSL sparse VHDX mode')
        after = allocated_bytes(disk)
        result.update(
            sparse_enabled=bool(is_sparse_file(disk)),
            already_enabled=False,
            vhdx_bytes=after,
            reclaimed_bytes=max(0, before - after),
        )
    except Exception as exc:
        result['error'] = str(exc)
    finally:
        if stopped:
            try:
                if not manager._start_wsl_podman_service(force=True):
                    raise RuntimeError(manager.runtime.last_error or 'Runtime restart failed')
            except Exception as exc:
                result['warning'] = f'Runtime restart failed: {exc}'
    return result
