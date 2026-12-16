'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const NODE_EXE = process.execPath;

function resolveCargo() {
  const exeName = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    const candidate = path.join(trimmed, exeName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const fallback = path.join(os.homedir(), '.cargo', 'bin', exeName);
  if (fs.existsSync(fallback)) {
    return fallback;
  }
  return null;
}

function buildCargoEnv(cargoPath) {
  const env = { ...process.env };
  const cargoBin = path.dirname(cargoPath);
  const currentPath = env.PATH || env.Path || '';
  const pathKey = process.platform === 'win32' && !env.PATH && env.Path ? 'Path' : 'PATH';
  const entries = currentPath
    .split(path.delimiter)
    .map((entry) => entry.replace(/[\\/]+$/, '').toLowerCase())
    .filter(Boolean);
  if (!entries.includes(cargoBin.replace(/[\\/]+$/, '').toLowerCase())) {
    env[pathKey] = currentPath ? `${cargoBin}${path.delimiter}${currentPath}` : cargoBin;
  }
  return env;
}

function mtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch (_) {
    return 0;
  }
}

function maxMtimeInTree(rootPath, skipRelPrefixes = []) {
  let maxMtime = 0;
  const walk = (absDir, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (skipRelPrefixes.some((p) => rel === p || rel.startsWith(`${p}/`))) {
        continue;
      }
      const full = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        const mt = mtimeMs(full);
        if (mt > maxMtime) maxMtime = mt;
      }
    }
  };

  if (fs.existsSync(rootPath)) {
    const st = fs.statSync(rootPath);
    if (st.isFile()) return st.mtimeMs;
    if (st.isDirectory()) walk(rootPath, '');
  }
  return maxMtime;
}

function newestMtime(paths) {
  let maxMtime = 0;
  for (const p of paths) {
    const mt = maxMtimeInTree(p);
    if (mt > maxMtime) maxMtime = mt;
  }
  return maxMtime;
}

function minOutputMtime(paths) {
  let minMtime = Infinity;
  for (const p of paths) {
    const mt = mtimeMs(p);
    if (mt === 0) return 0;
    if (mt < minMtime) minMtime = mt;
  }
  return minMtime === Infinity ? 0 : minMtime;
}

function runSyncOrExit(exe, args, label) {
  console.log(`[dev_start] ${label}...`);
  const res = spawnSync(exe, args, { cwd: ROOT, stdio: 'inherit' });
  if (res.error) {
    console.error(`[dev_start] Failed to run ${label}: ${res.error.message}`);
    process.exit(1);
  }
  if ((res.status ?? 1) !== 0) {
    process.exit(res.status ?? 1);
  }
}

function touchStamp(stampPath) {
  try {
    fs.writeFileSync(stampPath, String(Date.now()), 'utf8');
  } catch (_) {}
}

function ensureFrontendUpToDate(forceRebuild) {
  const tsStamp = path.join(ROOT, 'build', '.dev-ts-stamp');
  const tsOut = path.join(ROOT, 'src', 'vector-runtime.js');
  const tsBaseTime = mtimeMs(tsOut);
  const tsOutTime = tsBaseTime > 0 ? Math.max(tsBaseTime, mtimeMs(tsStamp)) : 0;
  const tsInTime = newestMtime([
    path.join(ROOT, 'src', 'vector-runtime.ts'),
    path.join(ROOT, 'tsconfig.vector.json'),
  ]);
  if (forceRebuild || tsOutTime === 0 || tsInTime > tsOutTime) {
    runSyncOrExit(
      NODE_EXE,
      [path.join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', path.join(ROOT, 'tsconfig.vector.json')],
      'Compiling vector-runtime.ts'
    );
    touchStamp(tsStamp);
  }

  const previewStamp = path.join(ROOT, 'build', '.dev-preview-stamp');
  const previewOutputs = [
    path.join(ROOT, 'src', 'preview-codemirror.js'),
    path.join(ROOT, 'src', 'preview-table.js'),
    path.join(ROOT, 'src', 'preview-sanitize.js'),
    path.join(ROOT, 'src/vendor/file-preview/bundled-LICENSES.txt'),
  ];
  const previewInputs = [
    path.join(ROOT, 'src', 'preview-codemirror-entry.js'),
    path.join(ROOT, 'src', 'preview-table-entry.js'),
    path.join(ROOT, 'src', 'preview-sanitize-entry.js'),
    path.join(ROOT, 'build', 'build_preview.js'),
    path.join(ROOT, 'package.json'),
  ];
  const previewBaseTime = minOutputMtime(previewOutputs);
  const previewOutTime = previewBaseTime > 0 ? Math.max(previewBaseTime, mtimeMs(previewStamp)) : 0;
  if (forceRebuild || previewOutTime === 0 || newestMtime(previewInputs) > previewOutTime) {
    runSyncOrExit(NODE_EXE, [path.join(ROOT, 'build', 'build_preview.js')], 'Building preview assets');
    touchStamp(previewStamp);
  }
}

function ensureBackendDebugUpToDate(forceRebuild, cargoPath, cargoEnv, binName) {
  const exeName = process.platform === 'win32' ? `${binName}.exe` : binName;
  const debugExe = path.join(ROOT, 'backend-rs', 'target', 'debug', exeName);
  const exeTime = mtimeMs(debugExe);
  const rustInputsTime = newestMtime([
    path.join(ROOT, 'backend-rs', 'Cargo.toml'),
    path.join(ROOT, 'backend-rs', 'Cargo.lock'),
    path.join(ROOT, 'backend-rs', 'src'),
  ]);
  if (forceRebuild || exeTime === 0 || rustInputsTime > exeTime) {
    console.log(`[dev_start] Building Rust debug binary (${exeName})...`);
    const res = spawnSync(
      cargoPath,
      ['build', '--manifest-path', path.join(ROOT, 'backend-rs', 'Cargo.toml'), '--bin', binName],
      { cwd: ROOT, env: cargoEnv, stdio: 'inherit' }
    );
    if (res.error) {
      console.error(`[dev_start] Failed to launch Cargo: ${res.error.message}`);
      process.exit(1);
    }
    if ((res.status ?? 1) !== 0) {
      process.exit(res.status ?? 1);
    }
  }
  return debugExe;
}

function parseArgs(rawArgs) {
  let forceRebuild = false;
  const appArgs = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === '--rebuild') {
      forceRebuild = true;
    } else {
      appArgs.push(arg);
    }
  }
  return { forceRebuild, appArgs };
}

async function main() {
  const cargoPath = resolveCargo();
  if (!cargoPath) {
    console.error(
      '[dev_start] Could not find Cargo (Rust toolchain) in PATH or %USERPROFILE%\\.cargo\\bin. Install Rust from https://rustup.rs and retry.'
    );
    process.exit(1);
  }

  const { forceRebuild, appArgs } = parseArgs(process.argv.slice(2));
  const cargoEnv = buildCargoEnv(cargoPath);

  console.log('[dev_start] Launching Electron dev mode...');
  ensureFrontendUpToDate(forceRebuild);

  const electronBin = process.platform === 'win32' ? 'electron.exe' : 'electron';
  const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', electronBin);
  if (!fs.existsSync(electronExe)) {
    console.error(`[dev_start] Missing Electron executable: ${electronExe}`);
    process.exit(1);
  }
  const appExe = ensureBackendDebugUpToDate(forceRebuild, cargoPath, cargoEnv, 'app');
  const launchEnv = {
    ...cargoEnv,
    PRIMIGENIUS_RUST_EXE: appExe,
  };
  const child = spawn(electronExe, ['.', ...appArgs], {
    cwd: ROOT,
    env: launchEnv,
    stdio: 'inherit',
  });
  child.on('error', (err) => {
    console.error(`[dev_start] Failed to launch Electron: ${err.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code == null ? 1 : code);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
