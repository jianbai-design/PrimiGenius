# -*- mode: python ; coding: utf-8 -*-

import os

_spec_path = globals().get('SPECPATH')
if _spec_path:
    _spec_dir = os.path.abspath(_spec_path)
else:
    _spec_file = globals().get('__file__', 'app.spec')
    _spec_dir = os.path.abspath(os.path.dirname(_spec_file)) if os.path.dirname(_spec_file) else os.getcwd()
_icon_path = os.path.abspath(os.path.join(_spec_dir, '..', 'build', 'icon.ico'))
_icon_arg = _icon_path if os.path.exists(_icon_path) else None

_LOCAL_BACKEND_MODULES = [
    'analysis_queue',
    'cli_binder',
    'container_metrics',
    'embedded_runtime',
    'java_runtime',
    'library_compat',
    'log_journal',
    'offline_r',
    'output_postprocess',
    'plugin_archive',
    'plugin_registry',
    'plugin_source',
    'podman_manager',
    'resource_state',
    'runtime_logs',
    'runtime_migration',
    'runtime_selection',
    'runtime_storage',
    'wsl_io_accel',
    'wsl_registration',
    'wsl_uninstall',
]
_missing_local_modules = [
    mod for mod in _LOCAL_BACKEND_MODULES
    if not os.path.isfile(os.path.join(_spec_dir, f'{mod}.py'))
]
if _missing_local_modules:
    raise FileNotFoundError(
        f'Missing local backend module(s) declared in app.spec: {", ".join(_missing_local_modules)}'
    )

a = Analysis(
    [os.path.join(_spec_dir, 'app.py')],
    pathex=[_spec_dir],
    binaries=[],
    datas=[],
    hiddenimports=[
        'docker',
        'docker.api',
        'docker.api.client',
        'docker.api.container',
        'docker.api.image',
        'docker.api.plugin',
        'docker.api.secret',
        'docker.api.service',
        'docker.api.swarm',
        'docker.api.volume',
        'docker.auth',
        'docker.credentials',
        'docker.errors',
        'docker.models',
        'docker.models.containers',
        'docker.models.images',
        'docker.models.networks',
        'docker.models.nodes',
        'docker.models.plugins',
        'docker.models.resource',
        'docker.models.secrets',
        'docker.models.services',
        'docker.models.swarm',
        'docker.models.volumes',
        'docker.transport',
        'docker.utils',
        'docker.utils.build',
        'docker.utils.config',
        'docker.utils.decorators',
        'docker.utils.fnmatch',
        'docker.utils.json_stream',
        'docker.utils.proxy',
        'docker.utils.socket',
        'win32file',
        'win32pipe',
        'win32event',
        'win32api',
        'waitress',
        'waitress.adjustments',
        'waitress.buffers',
        'waitress.channel',
        'waitress.compat',
        'waitress.parser',
        'waitress.proxy_headers',
        'waitress.receiver',
        'waitress.rfc7230',
        'waitress.runner',
        'waitress.server',
        'waitress.task',
        'waitress.trigger',
        'waitress.utilities',
        'waitress.wasyncore',
        *_LOCAL_BACKEND_MODULES,
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='app',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
    icon=_icon_arg,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name='app',
)
