"""Build a local NSIS installer; --release additionally requires acceptance."""
import argparse
import ctypes
import datetime
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
from runtime_delivery import prepare as prepare_runtime_delivery
from build_r_environment import verify as verify_r_environment
from installer_templates import prepare as prepare_installer_templates
from java_delivery import prepare as prepare_java_delivery

ROOT = pathlib.Path(__file__).resolve().parents[1]


def _find_cargo():
    found = shutil.which('cargo')
    if found:
        return found
    candidate = pathlib.Path.home() / '.cargo' / 'bin' / ('cargo.exe' if os.name == 'nt' else 'cargo')
    if candidate.is_file():
        return str(candidate)
    raise RuntimeError('Cargo (Rust toolchain) is not on PATH; install Rust from https://rustup.rs')


def run(command, cwd=ROOT, env=None):
    started = time.perf_counter()
    print('[build] ' + subprocess.list2cmdline([str(x) for x in command]), flush=True)
    subprocess.run([str(x) for x in command], cwd=cwd, env=env, check=True)
    return time.perf_counter() - started


def build_rust_executable(cargo, project_dir, env, bin_name='app'):
    command = [cargo, 'build', '--release', '--bin', bin_name,
               '--message-format=json-render-diagnostics']
    print(f'[build] 正在编译 {bin_name} release，首次或源码变更后可能需要几分钟。', flush=True)
    print('[build] ' + subprocess.list2cmdline(command), flush=True)
    executable = None
    with subprocess.Popen(command, cwd=project_dir, env=env, stdout=subprocess.PIPE,
                          encoding='utf-8', errors='replace') as process:
        for line in process.stdout:
            if not line.startswith('{'):
                print(line, end='', flush=True)
                continue
            event = json.loads(line)
            if (event.get('reason') == 'compiler-artifact'
                    and event.get('target', {}).get('name') == bin_name
                    and event.get('executable')):
                executable = pathlib.Path(event['executable'])
        if (status := process.wait()) != 0:
            raise subprocess.CalledProcessError(status, command)
    if executable is None or executable.suffix.lower() != '.exe' or not executable.is_file():
        raise RuntimeError(f'Cargo did not report a Windows {bin_name} executable')
    return executable


def _disable_windows_quick_edit():
    """Disable Windows console QuickEdit Mode so mouse clicks do not freeze stdout."""
    if os.name != 'nt':
        return
    try:
        kernel32 = ctypes.windll.kernel32
        std_input_handle = -10
        enable_quick_edit_mode = 0x0040
        enable_extended_flags = 0x0080
        handle = kernel32.GetStdHandle(std_input_handle)
        mode = ctypes.c_uint32()
        if handle and kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            new_mode = (mode.value & ~enable_quick_edit_mode) | enable_extended_flags
            kernel32.SetConsoleMode(handle, new_mode)
    except Exception:
        pass


def format_completion_summary(installer_path, output_dir, digest, build_seconds):
    """Format a user-friendly build completion banner with installer metadata."""
    size_mb = installer_path.stat().st_size / (1024 * 1024)
    border = '=' * 64
    lines = [
        '',
        border,
        '  打包已完成！',
        f'  安装包名称: {installer_path.name}',
        f'  安装包位置: {installer_path}',
        f'  输出目录  : {output_dir}',
        f'  文件大小  : {size_mb:.2f} MB',
        f'  总耗时    : {build_seconds:.1f} 秒',
        f'  SHA256    : {digest}',
        border,
    ]
    return '\n'.join(lines)


def main():
    _disable_windows_quick_edit()
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    started = time.perf_counter()
    timings = {}
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--release', action='store_true', help='Require complete recorded acceptance (never publishes)')
    parser.add_argument('--check', action='store_true', help='Check prerequisites without building')
    parser.add_argument('--r-bundle', type=pathlib.Path, default=ROOT / 'runtime/r-environment')
    parser.add_argument('--runtime-bundle', type=pathlib.Path, default=ROOT / 'runtime/release')
    args = parser.parse_args()
    args.r_bundle = args.r_bundle.resolve()
    args.runtime_bundle = args.runtime_bundle.resolve()
    node = shutil.which('node')
    if not node:
        raise RuntimeError('Node.js is not on PATH')
    cargo = _find_cargo()
    required_files = [
        'backend-rs/Cargo.toml',
        'build/installer.nsh',
        'build/installer-uninstall.nsh',
        'build/installer-r-wait.ps1',
        'build/icon.ico',
        'build/jre8.zip',
        'build/wsl.2.7.3.0.x64.msi',
        'build/build_preview.js',
        'node_modules/typescript/bin/tsc',
        'node_modules/esbuild/package.json',
        'main.js',
        'src/inner-browser.js',
        'build/electron-builder-wrapper.js',
        'node_modules/electron-builder/package.json',
        'node_modules/electron/dist/electron.exe',
    ]
    for name in required_files:
        if not (ROOT / name).is_file():
            raise RuntimeError('Missing build resource: ' + name)
    verify = [sys.executable, '-B', ROOT / 'runtime/bundle.py', '--verify', '--dist', args.runtime_bundle]
    timings['runtime_verify'] = run(verify)
    r_manifest = verify_r_environment(args.r_bundle)
    if args.release:
        acceptance_path = args.r_bundle / 'acceptance.json'
        if not acceptance_path.is_file():
            raise RuntimeError(f'Missing offline R release acceptance file: {acceptance_path} (omit --release for a local verification installer)')
        acceptance = json.loads(acceptance_path.read_text(encoding='utf-8'))
        if acceptance.get('archive_sha256') != r_manifest['archive_sha256'] or not all(
                acceptance.get('checks', {}).get(name) is True for name in
                ('offline_install', 'upgrade', 'packages', 'gui', 'rollback', 'disk_usage')):
            raise RuntimeError('Offline R release acceptance is incomplete')
    if args.check:
        if args.release:
            with tempfile.TemporaryDirectory(prefix='installer-work-check-', dir=ROOT / 'build') as check_work:
                prepare_runtime_delivery(args.runtime_bundle, pathlib.Path(check_work) / 'runtime', True)
        print('[build] Prerequisites verified; no installer was built.')
        return
    if not args.release:
        print('[build] Local verification installer: full runtime/release acceptance is not asserted.', flush=True)
    timings['ui_compile'] = run([node, ROOT / 'node_modules/typescript/bin/tsc', '-p', ROOT / 'tsconfig.vector.json'])
    timings['preview_compile'] = run([node, ROOT / 'build/build_preview.js'])
    output_root = ROOT / 'dist_output'
    output_root.mkdir(exist_ok=True)
    output = pathlib.Path(tempfile.mkdtemp(prefix=datetime.datetime.now().strftime('%Y%m%d-%H%M%S-'), dir=output_root))
    work = pathlib.Path(tempfile.mkdtemp(prefix='installer-work-', dir=ROOT / 'build'))
    completion_summary = None
    try:
        runtime_delivery = work / 'runtime'
        stage_started = time.perf_counter()
        deduplication = prepare_runtime_delivery(args.runtime_bundle, runtime_delivery, args.release,
                                                 cache=ROOT / 'build/runtime-delivery-cache')
        timings['runtime_delivery'] = time.perf_counter() - stage_started
        print('[build] Runtime deduplication: ' + json.dumps(deduplication), flush=True)
        cargo_env = os.environ.copy()
        cargo_bin = str(pathlib.Path(cargo).parent)
        current_path = cargo_env.get('PATH', '')
        path_entries = [entry.rstrip('\\/').lower() for entry in current_path.split(os.pathsep) if entry]
        if cargo_bin.rstrip('\\/').lower() not in path_entries:
            cargo_env['PATH'] = cargo_bin + (os.pathsep + current_path if current_path else '')
        rust_started = time.perf_counter()
        rust_exe = build_rust_executable(cargo, ROOT / 'backend-rs', cargo_env, bin_name='app')
        timings['backend_build'] = time.perf_counter() - rust_started

        pkg_meta = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
        config = pkg_meta['build']
        backend = work / 'backend/app'
        backend.mkdir(parents=True, exist_ok=True)
        shutil.copy2(rust_exe, backend / 'app.exe')
        java_delivery = prepare_java_delivery(ROOT / 'build/jre8.zip', work / 'jre', config)
        nsis_templates = prepare_installer_templates(ROOT, work)
        hooks = work / 'installer-hooks.nsh'
        hooks.write_text('!define PG_JAVA_DIRECT_DELIVERY\n' + hooks.read_text(encoding='utf-8'), encoding='utf-8')
        config['nsis']['include'] = str(hooks)
        config['directories'] = {'app': str(ROOT), 'output': str(output), 'buildResources': str(ROOT / 'build')}
        for resource in config['extraResources']:
            resource['from'] = str(backend if resource['to'] == 'backend' else
                                   runtime_delivery if resource['to'] == 'runtime' else
                                   args.r_bundle if resource['to'] == 'r-environment' else ROOT / resource['from'])
        config_path = work / 'electron-builder.json'
        config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding='utf-8')
        timings['desktop_package_and_nsis'] = run([
            node, ROOT / 'build/electron-builder-wrapper.js',
            '--pg-nsis-templates', nsis_templates,
            '--config', config_path,
            '--win', '--x64', '--publish', 'never',
        ])
        installers = list(output.glob('PrimiGenius-Setup-*.exe'))
        if len(installers) != 1 or installers[0].stat().st_size == 0:
            raise RuntimeError('Expected one non-empty NSIS installer')
        with installers[0].open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        report = {'installer': installers[0].name, 'sha256': digest,
                  'build_seconds': time.perf_counter() - started, 'stage_seconds': timings,
                  'r_environment': r_manifest,
                  'runtime_deduplication': deduplication,
                  'java_delivery': java_delivery,
                  'release_acceptance_required': args.release, 'published': False,
                  'installation_tested': False}
        (output / 'build-result.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
        print(f'[build] SUCCESS: {installers[0]}\n[build] SHA256: {digest}', flush=True)
        completion_summary = format_completion_summary(installers[0], output, digest, report['build_seconds'])
    finally:
        # Only remove this invocation's scratch directory, never previous builds.
        if work.resolve().parent != (ROOT / 'build').resolve() or not work.name.startswith('installer-work-'):
            raise RuntimeError('Unexpected scratch path; refusing cleanup')
        shutil.rmtree(work)
        if output.is_dir() and not any(output.iterdir()):
            output.rmdir()
    if completion_summary:
        print(completion_summary, flush=True)


if __name__ == '__main__':
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        print(f'[build] FAILED: {error}', file=sys.stderr)
        sys.exit(1)
