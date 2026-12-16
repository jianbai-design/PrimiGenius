use std::fs::File;
use std::io::Read;
use std::path::Path;

use flate2::read::GzDecoder;
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::cli_binder::posix_shlex_quote;

pub const PENDING: &str = "PRIMIGENIUS_MIGRATION_PENDING";
pub const TRANSACTION: &str = "/usr/libexec/primigenius/.engine-migration";
pub const VERSION_COMMAND: &str = "if [ -e /usr/libexec/primigenius/.engine-migration ]; then printf \"PRIMIGENIUS_MIGRATION_PENDING\\n\"; else /usr/bin/podman --version; fi";

pub const MIGRATE_SCRIPT: &str = r#"
set -euE
step=preflight
trap 'echo "Runtime migration failed during $step (exit $?)" >&2' ERR
action=$1; archive=$2; member=$3; digest=$4; target=$5; static=$6; database=$7
txn=/usr/libexec/primigenius/.engine-migration
mkdir -p /run/primigenius /usr/libexec/primigenius
exec 9>/run/primigenius/engine-migration.lock
flock -n 9 || { echo 'Another runtime migration is in progress' >&2; exit 75; }
ram=''
idle() {
    for p in /proc/[0-9]*/exe; do
        exe=$(readlink "$p" 2>/dev/null) || continue
        case "$exe" in
            */podman|*/podman\ \(deleted\)|*/primigenius-engine|*/primigenius-engine\ \(deleted\)|*/conmon)
                echo "Close the previous runtime first; a container engine or task is still active: $exe" >&2
                return 1;;
        esac
    done
}
owned() {
    [ ! -L "$txn" ] && [ -f "$txn/owner" ] &&
        [ "$(cat "$txn/owner")" = 'PrimiGenius runtime migration v1' ]
}
clean() {
    owned || { echo 'Unrecognized migration directory was preserved' >&2; return 1; }
    for f in staticdir database old new db.sql db.sql-wal db.sql-shm db.sql-journal bolt_state.db; do rm -f -- "$txn/$f"; done
    rm -f -- "$txn/phase" "$txn/owner"
    rmdir -- "$txn"
}
recover() {
    [ -e "$txn" ] || return 0
    if [ ! -L "$txn" ] && rmdir -- "$txn" 2>/dev/null; then return 0; fi
    owned || { echo 'Unrecognized migration directory was preserved' >&2; return 1; }
    phase=$(cat "$txn/phase" 2>/dev/null || true)
    if [ "$phase" = committed ] || [ "$phase" = preparing ]; then clean; return; fi
    [ "$phase" = prepared ] || { echo 'Incomplete migration journal was preserved for recovery' >&2; return 1; }
    idle || return 1
    saved=$(cat "$txn/staticdir")
    saved_db=$(cat "$txn/database")
    case "$saved_db" in db.sql|bolt_state.db) ;; *) return 1;; esac
    case "$saved" in /*) ;; *) echo 'Invalid migration database path' >&2; return 1;; esac
    [ "$saved" != / ] && [ -d "$saved" ] || return 1
    [ ! -L /usr/bin/podman ] || return 1
    if [ -f "$txn/old" ]; then mv -f -- "$txn/old" /usr/bin/podman; fi
    for f in db.sql db.sql-wal db.sql-shm db.sql-journal bolt_state.db; do
        if [ -f "$txn/$f" ]; then
            cp -p -- "$txn/$f" "$saved/$f.primigenius-restore"
            mv -f -- "$saved/$f.primigenius-restore" "$saved/$f"
        else
            [ "$f" != "$saved_db" ] || { echo 'Migration database backup is missing' >&2; return 1; }
            rm -f -- "$saved/$f"
        fi
    done
    sync -f "$saved"
    printf 'committed\n' > "$txn/phase"
    clean
}
finish() {
    status=$?; trap - EXIT HUP INT TERM
    if [ "$status" -ne 0 ]; then
        if ! recover; then echo 'Migration recovery is pending; existing storage and recovery files were preserved' >&2; fi
    fi
    if [ -n "$ram" ]; then
        for f in before after; do rm -f -- "$ram/$f"; done
        rmdir -- "$ram"
    fi
    exit "$status"
}
trap finish EXIT
trap 'exit 130' HUP INT TERM
recover
if [ "$action" = recover ]; then /usr/bin/podman --version; exit 0; fi
idle
[ -f /usr/bin/podman ] && [ ! -L /usr/bin/podman ] || { echo 'Unsupported Linux CLI installation was preserved' >&2; exit 1; }
[ "$(command -v podman)" -ef /usr/bin/podman ] || { echo 'A different podman executable is selected by PATH' >&2; exit 1; }
case "$database" in db.sql|bolt_state.db) ;; *) exit 1;; esac
[ -f "$static/$database" ] && [ ! -L "$static/$database" ] || { echo 'Existing database was not found; storage was preserved' >&2; exit 1; }
ram=$(mktemp -d /run/primigenius/migration.XXXXXX)
snapshot() {
    /usr/bin/podman info --format '{{.Host.DatabaseBackend}}|{{.Store.GraphRoot}}|{{.Store.RunRoot}}|{{.Store.GraphDriverName}}|{{.Store.VolumePath}}'
    printf '\nIMAGES\n'; /usr/bin/podman images --no-trunc --format '{{.ID}}' | LC_ALL=C sort -u
    printf '\nCONTAINERS\n'; /usr/bin/podman ps -a --no-trunc --format '{{.ID}}' | LC_ALL=C sort
    printf '\nVOLUMES\n'; /usr/bin/podman volume ls --format '{{.Name}}' | LC_ALL=C sort
    printf '\nNETWORKS\n'; /usr/bin/podman network ls --format '{{.ID}}|{{.Name}}' | LC_ALL=C sort
}
set -o pipefail
[ -z "$(/usr/bin/podman ps -a --format '{{.State}}' | grep -Ev '^(created|configured|exited|stopped)$' || [ "$?" = 1 ])" ] || {
    echo 'Running or paused containers were preserved; finish the tasks before migration' >&2; exit 1;
}
step=inventory
snapshot > "$ram/before"
idle
umask 077
step=backup
mkdir "$txn"
printf 'PrimiGenius runtime migration v1\n' > "$txn/owner"
printf 'preparing\n' > "$txn/phase"
printf '%s\n' "$static" > "$txn/staticdir"
printf '%s\n' "$database" > "$txn/database"
for f in db.sql db.sql-wal db.sql-shm db.sql-journal bolt_state.db; do
    if [ -e "$static/$f" ]; then
        [ -f "$static/$f" ] && [ ! -L "$static/$f" ] || exit 1
        cp -p -- "$static/$f" "$txn/$f"
    fi
done
step=extraction
tar -xOzf "$archive" -- "$member" > "$txn/new"
printf '%s  %s\n' "$digest" "$txn/new" | sha256sum -c - >/dev/null
step=verification
chmod 755 "$txn/new"
staged_version=$("$txn/new" --version)
[ "${staged_version##* }" = "$target" ] || { echo 'Staged Linux CLI has the wrong fixed version' >&2; exit 1; }
[ "$(stat -c %d "$txn/new")" = "$(stat -c %d /usr/bin/podman)" ] || exit 1
step=replacement
idle
ln -- /usr/bin/podman "$txn/old"
printf 'prepared\n' > "$txn/phase"
sync -f "$txn"
mv -f -- "$txn/new" /usr/bin/podman
step=validation
snapshot > "$ram/after"
before_digest=$(sha256sum < "$ram/before")
after_digest=$(sha256sum < "$ram/after")
[ "$before_digest" = "$after_digest" ] || { echo 'Existing storage inventory changed; restoring the previous engine' >&2; exit 1; }
printf '%s  /usr/bin/podman\n' "$digest" | sha256sum -c - >/dev/null
printf 'committed\n' > "$txn/phase"
sync -f "$txn"
step=cleanup
clean
printf 'PrimiGenius fixed engine %s adopted the existing store; migration files removed\n' "$target"
"#;

pub fn build_migrate_command(
    action: &str,
    archive: &str,
    member: &str,
    digest: &str,
    target: &str,
    static_dir: &str,
    database: &str,
) -> String {
    format!(
        "/bin/bash -c {} primigenius-migrate {}",
        posix_shlex_quote(MIGRATE_SCRIPT),
        [action, archive, member, digest, target, static_dir, database]
            .iter()
            .map(|v| posix_shlex_quote(v))
            .collect::<Vec<_>>()
            .join(" ")
    )
}

pub fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn pinned_cli_member(
    bundle_dir: &Path,
    manifest: &Value,
    wsl_archive_path: &str,
) -> Result<(String, String, String), String> {
    let archive_path = bundle_dir.join("rootfs.tar.gz");
    let expected = manifest
        .get("files")
        .and_then(|f| f.get("rootfs.tar.gz"))
        .and_then(Value::as_str)
        .ok_or_else(|| "The fixed runtime archive has no checksum".to_string())?;

    let actual = sha256_file_hex(&archive_path)
        .map_err(|e| format!("Could not read runtime archive: {}", e))?;
    if actual != expected {
        return Err(
            "The fixed runtime archive checksum does not match; existing engine was preserved"
                .to_string(),
        );
    }

    let file = File::open(&archive_path).map_err(|e| e.to_string())?;
    let gz = GzDecoder::new(file);
    let mut tar = tar::Archive::new(gz);
    for ent_res in tar.entries().map_err(|e| e.to_string())? {
        let mut entry = ent_res.map_err(|e| e.to_string())?;
        let raw_name = entry
            .header()
            .path()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        let trimmed = raw_name.strip_prefix("./").unwrap_or(&raw_name);
        if trimmed == "usr/bin/podman" {
            if !entry.header().entry_type().is_file() {
                return Err("The fixed Linux CLI must be a regular file".to_string());
            }
            let mut hasher = Sha256::new();
            let mut buf = vec![0u8; 256 * 1024];
            loop {
                let n = entry.read(&mut buf).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
            }
            return Ok((
                wsl_archive_path.to_string(),
                raw_name,
                hex::encode(hasher.finalize()),
            ));
        }
    }
    Err("The fixed Linux CLI is missing from the runtime archive".to_string())
}

pub fn check_patch_series_compatible(installed: &str, target: &str) -> Result<(), String> {
    let ver_re = Regex::new(r"^(\d+)\.(\d+)\.(\d+)$").unwrap();
    let Some(src) = ver_re.captures(installed.trim()) else {
        return Err(format!(
            "Existing Linux engine {} cannot yet be migrated to fixed engine {}; existing data was preserved",
            installed, target
        ));
    };
    let Some(dst) = ver_re.captures(target.trim()) else {
        return Err(format!(
            "Existing Linux engine {} cannot yet be migrated to fixed engine {}; existing data was preserved",
            installed, target
        ));
    };
    if src.get(1).map(|m| m.as_str()) != dst.get(1).map(|m| m.as_str())
        || src.get(2).map(|m| m.as_str()) != dst.get(2).map(|m| m.as_str())
    {
        return Err(format!(
            "Existing Linux engine {} cannot yet be migrated to fixed engine {}; existing data was preserved",
            installed, target
        ));
    }
    Ok(())
}

pub fn parse_static_dir_from_probe(stdout: &str, stderr: &str) -> Result<(String, &'static str), String> {
    let info: Value = serde_json::from_str(stdout)
        .map_err(|e| format!("Invalid podman info JSON during migration: {}", e))?;
    let backend = info
        .get("host")
        .and_then(|h| h.get("databaseBackend"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let db_file = match backend {
        "sqlite" => "db.sql",
        "boltdb" => "bolt_state.db",
        _ => {
            return Err("The existing database backend is unsupported; existing data was preserved".to_string());
        }
    };

    let msg_re = Regex::new(r#"\bmsg=("(?:[^"\\]|\\.)*")"#).unwrap();
    let override_re = Regex::new(
        r#"^Overriding static dir "(?:[^"\\]|\\.)*" with ("(?:[^"\\]|\\.)*") from database$"#,
    )
    .unwrap();
    let mut static_dir: Option<String> = None;

    for line in stderr.lines() {
        let Some(caps) = msg_re.captures(line) else {
            continue;
        };
        let Ok(Value::String(message)) = serde_json::from_str::<Value>(&caps[1]) else {
            continue;
        };
        if let Some(rest) = message.strip_prefix("Using static dir ") {
            static_dir = Some(rest.to_string());
        }
        if let Some(ocaps) = override_re.captures(&message) {
            if let Ok(Value::String(ov)) = serde_json::from_str::<Value>(&ocaps[1]) {
                static_dir = Some(ov);
            }
        }
    }

    let Some(sd) = static_dir else {
        return Err("The existing database location could not be verified; existing data was preserved".to_string());
    };
    if !sd.starts_with('/') || sd == "/" || sd.contains('\r') || sd.contains('\n') || sd.contains('\0') {
        return Err("The existing database location could not be verified; existing data was preserved".to_string());
    }
    Ok((sd, db_file))
}
