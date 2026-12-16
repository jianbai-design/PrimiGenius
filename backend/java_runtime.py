"""Embedded Java runtime discovery, extraction, and version resolution."""

import os
import re
import shutil
import uuid
import zipfile

DEFAULT_JAVA_VERSION = '8'


class JavaRuntimeManager:
    """Manage bundled Java runtimes installed under the application directory."""

    def __init__(self, app_install_dir, base_dir, is_frozen, log_fn=None):
        self.app_install_dir = app_install_dir
        self.base_dir = base_dir
        self.is_frozen = bool(is_frozen)
        self._log = log_fn or (lambda _msg: None)
        self.java_dir = os.path.join(app_install_dir, 'java')
        self.java_jre_dir = os.path.join(self.java_dir, 'jre')
        self.java_exe = os.path.join(self.java_jre_dir, 'bin', 'java.exe')
        self.java_javaw_exe = os.path.join(self.java_jre_dir, 'bin', 'javaw.exe')
        self.runtimes = {
            '8': {
                'label': 'JRE 8',
                'dir': self.java_jre_dir,
                'zip_names': ('jre8.zip',),
            },
        }
        self._ready = {}

    def normalize_version(self, version=None):
        raw = str(version or '').strip().lower()
        if not raw or raw in ('default', 'legacy', 'java8', 'jre8', 'jdk8', '8', '1.8'):
            return DEFAULT_JAVA_VERSION
        match = re.search(r'(\d+)', raw)
        if match and match.group(1) in self.runtimes:
            return match.group(1)
        return DEFAULT_JAVA_VERSION

    def runtime_spec(self, version=None):
        version = self.normalize_version(version)
        return version, self.runtimes[version]

    def java_home(self, version=None):
        _, spec = self.runtime_spec(version)
        return spec['dir']

    def java_exe_path(self, version=None, gui=False):
        home = self.java_home(version)
        exe_name = 'javaw.exe' if gui else 'java.exe'
        return os.path.join(home, 'bin', exe_name)

    def find_embedded_jre_zip(self, version=None):
        version, spec = self.runtime_spec(version)
        zip_names = spec.get('zip_names') or (f'jre{version}.zip',)
        if self.is_frozen:
            base_dirs = [
                os.path.join(self.app_install_dir, 'resources'),
                os.path.join(self.base_dir, '..'),
                self.app_install_dir,
            ]
        else:
            base_dirs = [
                os.path.join(self.app_install_dir, 'build'),
                self.app_install_dir,
            ]
        for base in base_dirs:
            for zip_name in zip_names:
                p = os.path.normpath(os.path.join(base, zip_name))
                if os.path.isfile(p):
                    return p
        return None

    @staticmethod
    def find_extracted_java_home(root_dir):
        java_bin = os.path.join(root_dir, 'bin', 'java.exe')
        if os.path.isfile(java_bin):
            return root_dir
        try:
            for item in os.listdir(root_dir):
                item_path = os.path.join(root_dir, item)
                if not os.path.isdir(item_path):
                    continue
                java_bin = os.path.join(item_path, 'bin', 'java.exe')
                if os.path.isfile(java_bin):
                    return item_path
        except Exception:
            pass
        return None

    def ensure_environment(self, version=None, progress_cb=None):
        if callable(version) and progress_cb is None:
            progress_cb = version
            version = None
        version, spec = self.runtime_spec(version)
        target_dir = spec['dir']
        target_java = self.java_exe_path(version, gui=False)
        label = spec.get('label', f'JRE {version}')

        if version not in self._ready:
            self._ready[version] = os.path.isfile(target_java)
        if self._ready[version]:
            return True

        zip_path = self.find_embedded_jre_zip(version)
        if not zip_path:
            self._log(f"[ERROR] Embedded {label} zip not found. Cannot setup Java environment offline.")
            if progress_cb:
                progress_cb(100, f'{label} not embedded in installation')
            return False

        if progress_cb:
            progress_cb(10, f'Extracting embedded {label}...')
        os.makedirs(self.java_dir, exist_ok=True)
        extract_dir = os.path.join(self.java_dir, f'.extract-{version}-{uuid.uuid4().hex[:8]}')
        try:
            if os.path.isdir(extract_dir):
                shutil.rmtree(extract_dir)
            os.makedirs(extract_dir, exist_ok=True)
            with zipfile.ZipFile(zip_path, 'r') as zf:
                if progress_cb:
                    progress_cb(20, 'Extracting JRE files...')
                zf.extractall(extract_dir)
                if progress_cb:
                    progress_cb(80, 'Organizing JRE directory...')
            extracted_home = self.find_extracted_java_home(extract_dir)
            if not extracted_home:
                raise RuntimeError(f'java.exe not found in {zip_path}')
            if os.path.isdir(target_dir):
                shutil.rmtree(target_dir)
            shutil.move(extracted_home, target_dir)
            try:
                if os.path.isdir(extract_dir):
                    shutil.rmtree(extract_dir)
            except Exception:
                pass
            self._ready[version] = os.path.isfile(target_java)
            if self._ready[version]:
                if progress_cb:
                    progress_cb(100, 'Java environment ready')
                return True
            self._log(f"[ERROR] Java exe not found after extraction: {target_java}")
            if progress_cb:
                progress_cb(100, 'Java setup incomplete')
            return False
        except Exception as e:
            try:
                if os.path.isdir(extract_dir):
                    shutil.rmtree(extract_dir)
            except Exception:
                pass
            self._log(f"[ERROR] Failed to setup {label} environment: {e}")
            if progress_cb:
                progress_cb(100, f'Java setup failed: {e}')
            return False

    def get_java_home(self, version=None):
        home = self.java_home(version)
        if os.path.isdir(home):
            return home
        return None

    def get_java_exe(self, gui=True, version=None):
        if gui:
            javaw = self.java_exe_path(version, gui=True)
            if os.path.isfile(javaw):
                return javaw
        java = self.java_exe_path(version, gui=False)
        if os.path.isfile(java):
            return java
        return None

    def get_plugin_java_version(self, cfg):
        for key in ('java_version', 'java_runtime', 'required_java', 'required_java_version'):
            if cfg.get(key):
                return self.normalize_version(cfg.get(key))
        return DEFAULT_JAVA_VERSION
