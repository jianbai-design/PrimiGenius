"""Plugin configuration discovery, mtime caching, and helper utilities."""

import copy
import datetime
import json
import os
import stat
import threading


def find_binary_path(plugin_dir, binary_name):
    bin_root = os.path.join(plugin_dir, 'bin')
    if not os.path.exists(bin_root):
        return None, None

    def _rel(root):
        """Return relative path from bin_root, with '.' normalized to '' for cleaner paths."""
        r = os.path.relpath(root, bin_root).replace('\\', '/')
        return '' if r == '.' else r

    # Pass 1: exact name match (case-sensitive)
    for root, _dirs, files in os.walk(bin_root):
        if binary_name in files:
            return os.path.join(root, binary_name), _rel(root)
    # Pass 2: case-insensitive exact match
    bn_lower = binary_name.lower()
    for root, _dirs, files in os.walk(bin_root):
        for f in files:
            if f.lower() == bn_lower:
                return os.path.join(root, f), _rel(root)
    # Pass 3: prefix match (e.g. binary_name="hisat2" matches "hisat2-build")
    for root, _dirs, files in os.walk(bin_root):
        for f in files:
            if f.startswith(binary_name) and not f.endswith('.zip') and not f.endswith('.json'):
                return os.path.join(root, f), _rel(root)
    # Pass 4: the binary might be inside a 'bin/' subdirectory within the extracted package
    inner_bin = os.path.join(bin_root, 'bin')
    if os.path.isdir(inner_bin):
        for root, _dirs, files in os.walk(inner_bin):
            if binary_name in files:
                return os.path.join(root, binary_name), _rel(root)
    return None, None


def get_plugin_name(cfg, lang='en'):
    raw = cfg.get('name', '')
    if isinstance(raw, dict):
        return raw.get(lang) or raw.get('en') or raw.get('zh') or ''
    return raw if isinstance(raw, str) else ''


def load_json_file(path):
    """Load JSON with BOM tolerance and encoding fallback."""
    with open(path, 'rb') as f:
        raw = f.read()
    for enc in ('utf-8-sig', 'utf-8', 'gb18030', 'latin-1'):
        try:
            text = raw.decode(enc)
            return json.loads(text)
        except (UnicodeDecodeError, json.JSONDecodeError):
            continue
    with open(path, 'r', encoding='utf-8-sig', errors='replace') as f:
        return json.load(f)


def extract_sample_name(file_obj):
    filename = file_obj
    if isinstance(file_obj, list):
        if len(file_obj) > 0:
            filename = file_obj[0]
        else:
            return 'unknown_sample'
    filename = os.path.basename(filename)
    extensions = [
        '.fq.gz', '.fastq.gz', '.fq', '.fastq', '.gz', '.pdb', '.pdbqt',
        '.bam', '.sam', '.fasta', '.fa', '.txt', '.csv',
    ]
    for ext in extensions:
        if filename.endswith(ext):
            filename = filename[:-len(ext)]
            break
    pair_suffixes = ['_1', '_2', '_R1', '_R2', '.1', '.2']
    for suffix in pair_suffixes:
        if filename.endswith(suffix):
            filename = filename[:-len(suffix)]
            break
    # Sanitize: replace spaces and special chars to avoid shell issues
    return filename.replace(' ', '_')


def format_duration(seconds):
    return str(datetime.timedelta(seconds=int(seconds)))


def _stat_sig(path):
    try:
        st = os.stat(path)
        return (st.st_mtime_ns, st.st_size, st.st_mode)
    except OSError:
        return None


def _dir_entries_sig(path):
    try:
        items = []
        with os.scandir(path) as it:
            for entry in it:
                try:
                    st = entry.stat()
                    items.append((entry.name, st.st_mtime_ns, st.st_size))
                except OSError:
                    items.append((entry.name, None, None))
        items.sort()
        return tuple(items)
    except OSError:
        return None


def _plugin_install_sig(ppath, cfg, resolved_binary=None):
    if cfg.get('local_binary'):
        bin_root = os.path.join(ppath, 'bin')
        bin_sig = _stat_sig(bin_root)
        if cfg.get('is_installed') and resolved_binary:
            return ('local_binary', True, bin_sig, resolved_binary, _stat_sig(resolved_binary))
        inner_bin_sig = _stat_sig(os.path.join(bin_root, 'bin'))
        return ('local_binary', False, bin_sig, inner_bin_sig, _dir_entries_sig(bin_root))
    run_mode = cfg.get('run_mode')
    if run_mode == 'native_gui':
        if cfg.get('java_app'):
            main_jar = cfg.get('main_jar', '')
            return ('native_gui_java', _stat_sig(os.path.join(ppath, 'bin', main_jar)))
        launch_command = cfg.get('launch_command', '')
        if launch_command:
            launch_path = (
                launch_command
                if os.path.isabs(launch_command)
                else os.path.join(ppath, cfg.get('working_dir', ''), launch_command)
            )
            return ('native_gui_cmd', _stat_sig(launch_path))
        return ('native_gui_always',)
    if run_mode == 'native_java_cli':
        main_jar = cfg.get('main_jar', '')
        return ('native_java_cli', _stat_sig(os.path.join(ppath, 'bin', main_jar)))
    if run_mode == 'webapp':
        entry = cfg.get('webapp_entry', 'index.html')
        return ('webapp', _stat_sig(os.path.join(ppath, entry)))
    return None


class PluginRegistry:
    """Thread-safe plugin config registry with per-plugin mtime/install caching."""

    def __init__(self, plugins_dir_getter, r_image_getter, log_fn=None):
        self._plugins_dir = plugins_dir_getter
        self._r_image = r_image_getter
        self._log = log_fn or (lambda _msg: None)
        self._lock = threading.RLock()
        self._cache_root = None
        self._entry_cache = {}
        self._by_id_cache = {}
        self._config_path_cache = {}

    def _is_entry_fresh(self, ppath, cached, config_sig, r_image):
        if cached is None or config_sig is None:
            return False
        if cached.get('config_sig') != config_sig or cached.get('r_image') != r_image:
            return False
        return _plugin_install_sig(ppath, cached['cfg'], cached.get('resolved_binary')) == cached.get('install_sig')

    def _load_single_entry(self, ppath, cpath, config_sig, r_image):
        cfg = load_json_file(cpath)
        plugin_id = cfg['id']
        cfg['plugin_dir'] = ppath
        if str(cfg.get('type') or '').strip().lower().startswith('r'):
            cfg['configured_docker_image'] = cfg.get('docker_image')
            cfg['docker_image'] = r_image
        resolved_binary = None
        if cfg.get('local_binary'):
            full, rel = find_binary_path(ppath, cfg['binary_name'])
            cfg['is_installed'] = bool(full)
            resolved_binary = full
            if full:
                cfg['binary_subdir'] = rel
        elif cfg.get('run_mode') == 'native_gui':
            if cfg.get('java_app'):
                main_jar = cfg.get('main_jar', '')
                jar_path = os.path.join(ppath, 'bin', main_jar)
                cfg['is_installed'] = os.path.isfile(jar_path)
            else:
                launch_command = cfg.get('launch_command', '')
                if launch_command:
                    launch_path = (
                        launch_command
                        if os.path.isabs(launch_command)
                        else os.path.join(ppath, cfg.get('working_dir', ''), launch_command)
                    )
                    cfg['is_installed'] = os.path.isfile(launch_path)
                else:
                    cfg['is_installed'] = True
        elif cfg.get('run_mode') == 'native_java_cli':
            main_jar = cfg.get('main_jar', '')
            jar_path = os.path.join(ppath, 'bin', main_jar)
            cfg['is_installed'] = os.path.isfile(jar_path)
        elif cfg.get('run_mode') == 'webapp':
            entry = cfg.get('webapp_entry', 'index.html')
            entry_path = os.path.join(ppath, entry)
            cfg['is_installed'] = os.path.isfile(entry_path)
        else:
            cfg['is_installed'] = True

        if 'category' not in cfg:
            cfg['category'] = '默认分类'

        return {
            'plugin_id': plugin_id,
            'config_sig': config_sig,
            'r_image': r_image,
            'install_sig': _plugin_install_sig(ppath, cfg, resolved_binary),
            'resolved_binary': resolved_binary,
            'cfg': cfg,
        }

    def _reset_locked(self, new_root=None):
        self._entry_cache.clear()
        self._by_id_cache = {}
        self._cache_root = new_root

    def _sync_locked(self):
        plugins_dir = self._plugins_dir()
        r_image = self._r_image()
        abs_root = os.path.abspath(plugins_dir)
        if self._cache_root != abs_root:
            self._reset_locked(abs_root)

        if not os.path.isdir(plugins_dir):
            self._reset_locked(abs_root)
            return

        search_dirs = [plugins_dir]
        for subcat in ('linux', 'r'):
            subdir = os.path.join(plugins_dir, subcat)
            if os.path.isdir(subdir):
                search_dirs.append(subdir)

        seen_cpaths = set()
        by_id = {}

        for search_dir in search_dirs:
            try:
                with os.scandir(search_dir) as it:
                    entries = list(it)
            except OSError:
                continue
            for entry in entries:
                pid = entry.name
                if search_dir == plugins_dir and pid in ('linux', 'r'):
                    continue
                if not entry.is_dir():
                    continue
                ppath = entry.path
                cpath = os.path.join(ppath, 'config.json')
                config_sig = _stat_sig(cpath)
                if config_sig is None or not stat.S_ISREG(config_sig[2]):
                    continue
                seen_cpaths.add(cpath)
                cached = self._entry_cache.get(cpath)
                if self._is_entry_fresh(ppath, cached, config_sig, r_image):
                    plugin_entry = cached
                else:
                    try:
                        plugin_entry = self._load_single_entry(ppath, cpath, config_sig, r_image)
                        self._entry_cache[cpath] = plugin_entry
                    except Exception as e:
                        self._entry_cache.pop(cpath, None)
                        self._log(f"[WARN] Skip invalid plugin config: {cpath} ({e})")
                        continue
                by_id[plugin_entry['plugin_id']] = cpath

        for stale_path in [p for p in self._entry_cache if p not in seen_cpaths]:
            self._entry_cache.pop(stale_path, None)
        self._by_id_cache = by_id

    def load_all_plugins(self):
        """Load all plugin configs with per-plugin mtime caching and isolated copies."""
        with self._lock:
            self._sync_locked()
            return {
                pid: copy.deepcopy(self._entry_cache[cpath]['cfg'])
                for pid, cpath in self._by_id_cache.items()
                if cpath in self._entry_cache
            }

    def get_plugin_config(self, plugin_id):
        """Fetch an isolated copy of a single plugin config with O(1) mtime validation."""
        if not plugin_id:
            return None
        with self._lock:
            plugins_dir = self._plugins_dir()
            r_image = self._r_image()
            abs_root = os.path.abspath(plugins_dir)
            if self._cache_root != abs_root:
                self._reset_locked(abs_root)

            cpath = self._by_id_cache.get(plugin_id)
            if cpath:
                ppath = os.path.dirname(cpath)
                config_sig = _stat_sig(cpath)
                if config_sig is not None and stat.S_ISREG(config_sig[2]):
                    cached = self._entry_cache.get(cpath)
                    if self._is_entry_fresh(ppath, cached, config_sig, r_image):
                        return copy.deepcopy(cached['cfg'])
                    try:
                        entry = self._load_single_entry(ppath, cpath, config_sig, r_image)
                        self._entry_cache[cpath] = entry
                        if entry['plugin_id'] == plugin_id:
                            return copy.deepcopy(entry['cfg'])
                    except Exception as e:
                        self._entry_cache.pop(cpath, None)
                        self._log(f"[WARN] Skip invalid plugin config: {cpath} ({e})")

            self._sync_locked()
            cpath = self._by_id_cache.get(plugin_id)
            entry = self._entry_cache.get(cpath) if cpath else None
            return copy.deepcopy(entry['cfg']) if entry else None

    def invalidate_plugin_cache(self):
        """Clear plugin config cache so newly installed or edited plugins are detected immediately."""
        with self._lock:
            self._reset_locked(None)
            self._config_path_cache.clear()

    def find_config_by_id(self, target_id):
        if not target_id:
            return None
        plugins_dir = self._plugins_dir()
        with self._lock:
            if target_id in self._config_path_cache:
                cached = self._config_path_cache[target_id]
                if os.path.exists(cached):
                    return cached
                self._config_path_cache.pop(target_id, None)
            for subcat in ('', 'linux/', 'r/'):
                p = os.path.join(plugins_dir, subcat, target_id, 'config.json')
                if os.path.exists(p):
                    self._config_path_cache[target_id] = p
                    return p
            if not os.path.exists(plugins_dir):
                return None
            search_dirs = [plugins_dir]
            for subcat in ('linux', 'r'):
                subdir = os.path.join(plugins_dir, subcat)
                if os.path.isdir(subdir):
                    search_dirs.append(subdir)
            for search_dir in search_dirs:
                for pid in os.listdir(search_dir):
                    if search_dir == plugins_dir and pid in ('linux', 'r'):
                        continue
                    cpath = os.path.join(search_dir, pid, 'config.json')
                    if os.path.exists(cpath):
                        try:
                            cfg = load_json_file(cpath)
                            if cfg.get('id') == target_id:
                                self._config_path_cache[target_id] = cpath
                                return cpath
                        except Exception:
                            pass
            return None
