"""Build/export the pinned offline R runtime; never installs plugin R packages."""
import argparse
import lzma
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]

R_VERSION = '4.6.1'
BIOCONDUCTOR_VERSION = '3.23'
R_DOCKER_IMAGE_REPOSITORY = 'rocker/r-ver'
R_DOCKER_IMAGE_TAG = R_VERSION
R_DOCKER_IMAGE_DIGEST = 'sha256:18aac8c3b1fece4c60720f5f9b0dc066e04409c7de2896b28528e7be0bdd9535'
R_DOCKER_IMAGE_TAGGED = f'{R_DOCKER_IMAGE_REPOSITORY}:{R_DOCKER_IMAGE_TAG}'
R_DOCKER_IMAGE = f'{R_DOCKER_IMAGE_TAGGED}@{R_DOCKER_IMAGE_DIGEST}'
R_DOCKER_IMAGE_CONFIG_DIGEST = 'sha256:766543abfc3d0b569060c1b3a0c6f674e7a9c1258fb638d64a00a506c5a20fd7'
R_CUSTOM_RECIPE_VERSION = 6
R_CUSTOM_IMAGE = f'primigenius-r-base:r{R_VERSION}-bioc{BIOCONDUCTOR_VERSION}-v{R_CUSTOM_RECIPE_VERSION}'
R_RUST_SERIES = '1.89'
R_RUST_MIN_VERSION = '1.88.0'
R_SYSTEM_DEPS = (
    f'ca-certificates build-essential gfortran make pkg-config cmake rustc-{R_RUST_SERIES} cargo-{R_RUST_SERIES} '
    'libuv1-dev libgdal-dev libproj-dev libgeos-dev libudunits2-dev '
    'libharfbuzz-dev libfribidi-dev libfontconfig1-dev libfreetype-dev '
    'libpng-dev libtiff-dev libjpeg-dev libcairo2-dev libxt-dev '
    'libtcl8.6 libtk8.6 tcl8.6-dev tk8.6-dev tcl-dev tk-dev '
    'libcurl4-openssl-dev libxml2-dev libssl-dev libgit2-dev '
    'zlib1g-dev libbz2-dev liblzma-dev libsqlite3-dev'
)
_R_RUST_CHECK = (
    'rustc --version && cargo --version && '
    f'dpkg --compare-versions "$(rustc --version | cut -d \' \' -f2)" ge {R_RUST_MIN_VERSION} && '
    f'dpkg --compare-versions "$(cargo --version | cut -d \' \' -f2)" ge {R_RUST_MIN_VERSION} '
    f'|| {{ echo "[SYS-DEPS] Rust/Cargo >= {R_RUST_MIN_VERSION} required; R installation stopped." >&2; exit 1; }}; '
)
R_TCLTK_CHECK = (
    'suppressWarnings(library(tcltk)); '
    'stopifnot(tclvalue(tcl("expr", "1+1")) == "2"); '
)
_R_RUST_SETUP = (
    f'ln -sf /usr/bin/rustc-{R_RUST_SERIES} /usr/local/bin/rustc && '
    f'ln -sf /usr/bin/cargo-{R_RUST_SERIES} /usr/local/bin/cargo || exit 1; '
    + _R_RUST_CHECK
)
_R_APT_HTTPS_SETUP = (
    "sed -i 's|http://archive.ubuntu.com|https://archive.ubuntu.com|g; "
    "s|http://security.ubuntu.com|https://security.ubuntu.com|g' "
    "/etc/apt/sources.list.d/ubuntu.sources 2>/dev/null || true;"
)
R_APT_MIRRORS = (
    ('tuna', 'https://mirrors.tuna.tsinghua.edu.cn/ubuntu'),
    ('ustc', 'https://mirrors.ustc.edu.cn/ubuntu'),
    ('aliyun', 'https://mirrors.aliyun.com/ubuntu'),
    ('official', 'https://archive.ubuntu.com/ubuntu'),
)
R_CUSTOM_RECIPE_SHA256 = hashlib.sha256(json.dumps({
    'recipe_version': R_CUSTOM_RECIPE_VERSION,
    'base_image': R_DOCKER_IMAGE,
    'system_dependencies': R_SYSTEM_DEPS.split(),
    'rust_toolchain_setup': _R_RUST_SETUP,
    'apt_https_setup': _R_APT_HTTPS_SETUP,
    'apt_mirrors': R_APT_MIRRORS,
    'locale': 'en_US.UTF-8',
    'apt_retries': 3,
    'apt_timeout_seconds': 30,
    'apt_no_install_recommends': True,
}, sort_keys=True, separators=(',', ':')).encode('utf-8')).hexdigest()


def _r_custom_recipe_text():
    lines = [
        f'FROM docker.io/{R_DOCKER_IMAGE}',
        f'LABEL org.primigenius.r-version="{R_VERSION}"',
        f'LABEL org.primigenius.bioconductor-version="{BIOCONDUCTOR_VERSION}"',
        f'LABEL org.primigenius.base-digest="{R_DOCKER_IMAGE_DIGEST}"',
        f'LABEL org.primigenius.recipe-version="{R_CUSTOM_RECIPE_VERSION}"',
        f'LABEL org.primigenius.recipe-sha256="{R_CUSTOM_RECIPE_SHA256}"',
        'ARG APT_MIRROR=https://archive.ubuntu.com/ubuntu',
        'RUN set -eu; \\',
        '    echo "[APT] Using ${APT_MIRROR}"; \\',
        '    sed -i -E "s#https?://(archive\\.ubuntu\\.com|security\\.ubuntu\\.com)/ubuntu/?#${APT_MIRROR}/#g" /etc/apt/sources.list.d/ubuntu.sources; \\',
        '    echo "[APT] Refreshing Ubuntu package indexes..."; \\',
        '    apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Languages=none -o Dpkg::Use-Pty=0 update; \\',
        '    echo "[APT] Installing R system libraries..."; \\',
        '    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Dpkg::Use-Pty=0 install -y --no-install-recommends \\',
        '        locales \\',
    ]
    lines.extend(f'        {dep} \\' for dep in R_SYSTEM_DEPS.split())
    lines.extend([
        '    && \\',
        '    sed -i \'/en_US.UTF-8/s/^# //g\' /etc/locale.gen && \\',
        '    locale-gen en_US.UTF-8 && \\',
        '    ' + _R_RUST_SETUP + ' \\',
        '    apt-get clean && rm -rf /var/lib/apt/lists/*',
        'ENV LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8',
        '',
    ])
    return '\n'.join(lines)


def _custom_r_image_matches_contract(image):
    try:
        labels = ((image.attrs or {}).get('Config') or {}).get('Labels') or {}
        return (
            labels.get('org.primigenius.r-version') == R_VERSION and
            labels.get('org.primigenius.bioconductor-version') == BIOCONDUCTOR_VERSION and
            labels.get('org.primigenius.base-digest') == R_DOCKER_IMAGE_DIGEST and
            labels.get('org.primigenius.recipe-version') == str(R_CUSTOM_RECIPE_VERSION) and
            labels.get('org.primigenius.recipe-sha256') == R_CUSTOM_RECIPE_SHA256
        )
    except Exception:
        return False


def read_manifest(path, recipe):
    data = json.loads(Path(path).read_text(encoding='utf-8'))
    if data.get('schema') != 1 or data.get('recipe_sha256') != recipe:
        raise RuntimeError('Bundled R environment version does not match this application')
    for field in ('image_id', 'archive_sha256'):
        value = data.get(field, '').removeprefix('sha256:')
        if len(value) != 64 or any(c not in '0123456789abcdef' for c in value):
            raise RuntimeError('Invalid R environment manifest: ' + field)
    if data.get('archive') not in ('environment.tar.gz', 'environment.tar.xz'):
        raise RuntimeError('Invalid R environment archive name')
    for field in ('archive_bytes', 'image_bytes', 'required_free_bytes'):
        if not isinstance(data.get(field), int) or data[field] <= 0:
            raise RuntimeError('Invalid R environment size: ' + field)
    return data


def contract():
    """Return the pinned offline R runtime recipe contract."""
    return {
        'R_VERSION': R_VERSION,
        'BIOCONDUCTOR_VERSION': BIOCONDUCTOR_VERSION,
        'R_DOCKER_IMAGE_REPOSITORY': R_DOCKER_IMAGE_REPOSITORY,
        'R_DOCKER_IMAGE_TAG': R_DOCKER_IMAGE_TAG,
        'R_DOCKER_IMAGE_DIGEST': R_DOCKER_IMAGE_DIGEST,
        'R_DOCKER_IMAGE_TAGGED': R_DOCKER_IMAGE_TAGGED,
        'R_DOCKER_IMAGE': R_DOCKER_IMAGE,
        'R_DOCKER_IMAGE_CONFIG_DIGEST': R_DOCKER_IMAGE_CONFIG_DIGEST,
        'R_CUSTOM_RECIPE_VERSION': R_CUSTOM_RECIPE_VERSION,
        'R_CUSTOM_IMAGE': R_CUSTOM_IMAGE,
        'R_SYSTEM_DEPS': R_SYSTEM_DEPS,
        '_R_RUST_CHECK': _R_RUST_CHECK,
        'R_TCLTK_CHECK': R_TCLTK_CHECK,
        'R_CUSTOM_RECIPE_SHA256': R_CUSTOM_RECIPE_SHA256,
        '_r_custom_recipe_text': _r_custom_recipe_text,
        '_custom_r_image_matches_contract': _custom_r_image_matches_contract,
    }


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def verify(folder, recipe=None):
    c = contract()
    m = read_manifest(folder / 'manifest.json', recipe or c['R_CUSTOM_RECIPE_SHA256'])
    archive = folder / 'stage' / m['archive']
    if archive.stat().st_size != m['archive_bytes'] or sha(archive) != m['archive_sha256']:
        raise RuntimeError('R runtime archive checksum failed')
    for name, digest in m['metadata_files'].items():
        path = (folder / name).resolve()
        if not path.is_relative_to(folder.resolve()) or sha(path) != digest:
            raise RuntimeError('R runtime metadata checksum failed: ' + name)
    return m


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--distro', default='primigenius-runtime-test-20261017')
    parser.add_argument('--build', action='store_true', help='Build the maintained recipe in the selected release/test distro')
    parser.add_argument('--extend-runtime', type=Path, help='Extend a verified previous offline runtime without upgrading its existing system packages')
    parser.add_argument('--verify', action='store_true')
    parser.add_argument('--output', type=Path, default=ROOT / 'runtime/r-environment')
    args = parser.parse_args()
    if args.verify:
        print(json.dumps(verify(args.output), indent=2))
        return
    if args.output.exists():
        raise RuntimeError('Output already exists; choose a new output directory to preserve rollback')
    c = contract()
    baseline = None
    if args.extend_runtime:
        old = json.loads((args.extend_runtime / 'manifest.json').read_text(encoding='utf-8'))
        baseline = verify(args.extend_runtime, old['recipe_sha256'])
        if (baseline['r_version'], baseline['bioconductor_version']) != (c['R_VERSION'], c['BIOCONDUCTOR_VERSION']):
            raise RuntimeError('Incremental runtime must preserve the R/Bioconductor version')
        if not args.build:
            raise RuntimeError('--extend-runtime requires --build')
    def run(*command, timeout=1800):
        result = subprocess.run(['wsl.exe', '-d', args.distro, '-u', 'root', '--exec', *command],
                                capture_output=True, text=True, encoding='utf-8', errors='replace',
                                timeout=timeout, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if result.returncode:
            raise RuntimeError(result.stderr or result.stdout)
        return result.stdout.strip()
    def linux(path):
        return '/mnt/' + str(path)[0].lower() + str(path)[2:].replace('\\', '/')
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='r-release-', dir=ROOT / 'build') as scratch:
        scratch = Path(scratch)
        recipe = c['_r_custom_recipe_text']()
        if args.build:
            base_ref = baseline['image_id'] if baseline else 'docker.io/' + c['R_DOCKER_IMAGE_TAGGED']
            base = json.loads(run('podman', 'image', 'inspect', base_ref))[0]
            if not baseline and base['Id'].removeprefix('sha256:') != c['R_DOCKER_IMAGE_CONFIG_DIGEST'].removeprefix('sha256:'):
                raise RuntimeError('Release build requires the exact pinned base image')
            if baseline:
                labels = (base.get('Config') or {}).get('Labels') or {}
                expected = {'org.primigenius.recipe-sha256': baseline['recipe_sha256'],
                            'org.primigenius.r-version': c['R_VERSION'],
                            'org.primigenius.bioconductor-version': c['BIOCONDUCTOR_VERSION'],
                            'org.primigenius.base-digest': c['R_DOCKER_IMAGE_DIGEST']}
                if any(labels.get(key) != value for key, value in expected.items()):
                    raise RuntimeError('Previous runtime labels do not match its verified manifest and pinned base')
            build_recipe = 'FROM ' + base['Id'] + '\n' + recipe.split('\n', 1)[1]
            if baseline:
                build_recipe = build_recipe.replace('--no-install-recommends', '--no-install-recommends --no-upgrade')
            (scratch / 'Containerfile').write_text(build_recipe, encoding='utf-8')
            print(run('podman', 'build', '--pull=never', '-t', c['R_CUSTOM_IMAGE'],
                      '-f', linux(scratch / 'Containerfile'), linux(scratch), timeout=7200), flush=True)
        info = json.loads(run('podman', 'image', 'inspect', c['R_CUSTOM_IMAGE']))[0]
        from types import SimpleNamespace
        if not c['_custom_r_image_matches_contract'](SimpleNamespace(attrs=info)):
            raise RuntimeError('Existing image does not match the source recipe; use --build')
        cid = run('podman', 'create', '--network=none', c['R_CUSTOM_IMAGE'], 'sleep', '600')
        try:
            run('podman', 'start', cid)
            checks = 'set -e; ' + c['_R_RUST_CHECK'] + ' '
            checks += 'for dep in locales ' + c['R_SYSTEM_DEPS'] + '; do dpkg-query -W -f=\'${Status}\' "$dep" | grep -qx "install ok installed"; done; '
            checks += 'unset DISPLAY; Rscript -e \'stopifnot(as.character(getRversion()) == "' + c['R_VERSION'] + '"); ' + c['R_TCLTK_CHECK'] + 'cat("R_ENV_OK\\n")\''
            print(run('podman', 'exec', cid, 'bash', '-ec', checks), flush=True)
            inventory = 'p <- installed.packages(); cat(paste(sort(paste(p[,"Package"],p[,"Version"],sep="=")),collapse="\\n"))'
            r_packages = run('podman', 'exec', cid, 'Rscript', '-e', inventory)
            base_packages = ((args.extend_runtime / 'r-packages.txt').read_text(encoding='utf-8').strip() if baseline else
                             run('podman', 'run', '--rm', '--network=none', c['R_DOCKER_IMAGE_CONFIG_DIGEST'], 'Rscript', '-e', inventory))
            if r_packages != base_packages:
                raise RuntimeError('R package inventory differs from the pinned base; refusing to bundle plugin packages')
            package_list = run('podman', 'exec', cid, 'dpkg-query', '-W', '-f=${Package}\t${Version}\n')
            run('podman', 'exec', cid, 'bash', '-ec',
                "find /usr/share/doc -name copyright -type f -print0 > /tmp/license-files; "
                "find /usr/share/common-licenses /usr/local/lib/R -name 'COPYING*' -type f -print0 >> /tmp/license-files; "
                "tar --null -czf /tmp/licenses.tar.gz -T /tmp/license-files")
            run('podman', 'cp', cid + ':/tmp/licenses.tar.gz', linux(scratch / 'licenses.tar.gz'))
        finally:
            run('podman', 'rm', '-f', cid)
        if args.output.exists():
            raise RuntimeError('Output already exists; choose a new output directory to preserve rollback')
        staged = scratch / 'delivery'
        (staged / 'stage').mkdir(parents=True)
        # One compression envelope over uncompressed layers. Docker archives
        # retain the image config/identity and load on both old and new engines.
        raw = scratch / 'environment.tar'
        run('podman', 'save', '--format', 'docker-archive', '-o', linux(raw), info['Id'])
        archive = staged / 'stage/environment.tar.xz'
        sevenzip = ROOT / 'node_modules/7zip-bin/win/x64/7za.exe'
        if sys.platform == 'win32' and sevenzip.is_file():
            subprocess.run([str(sevenzip), 'a', '-txz', '-mx=6', '-mmt=4', str(archive), str(raw)],
                           check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        else:
            with raw.open('rb') as source, lzma.open(archive, 'wb', preset=6) as output:
                shutil.copyfileobj(source, output, 1024*1024)
        (staged / 'Containerfile').write_text(recipe, encoding='utf-8')
        (staged / 'packages.txt').write_text(package_list + '\n', encoding='utf-8')
        (staged / 'r-packages.txt').write_text(r_packages + '\n', encoding='utf-8')
        shutil.copyfile(scratch / 'licenses.tar.gz', staged / 'licenses.tar.gz')
        image_id = info['Id'] if info['Id'].startswith('sha256:') else 'sha256:' + info['Id']
        manifest = dict(schema=1, r_version=c['R_VERSION'], bioconductor_version=c['BIOCONDUCTOR_VERSION'],
                        recipe_sha256=c['R_CUSTOM_RECIPE_SHA256'], image_id=image_id,
                        archive=archive.name, archive_sha256=sha(archive), archive_bytes=archive.stat().st_size,
                        image_bytes=info['Size'], required_free_bytes=info['Size'] * 2 + 512*1024*1024,
                        space_policy='conservative: two image copies plus 512 MiB; acceptance records measured peak separately',
                        source_image=c['R_CUSTOM_IMAGE'], network_disabled_smoke_test=True,
                        metadata_files={name: sha(staged/name) for name in ('Containerfile','packages.txt','r-packages.txt','licenses.tar.gz')})
        if baseline:
            (staged / 'build.Containerfile').write_text(build_recipe, encoding='utf-8')
            manifest['build_parent_image_id'] = baseline['image_id']
            manifest['metadata_files']['build.Containerfile'] = sha(staged / 'build.Containerfile')
        (staged / 'manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
        verify(staged)
        shutil.move(str(staged), str(args.output))
        print(json.dumps(manifest, indent=2), flush=True)


if __name__ == '__main__':
    main()
