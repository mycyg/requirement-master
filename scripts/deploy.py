"""Deploy app/, client/, and optional desktop installers to /srv/yqgl.

Usage:
  python scripts/deploy.py             # deploy app + restart web
  python scripts/deploy.py --no-restart
  python scripts/deploy.py --env       # also upload app/.env (must exist locally)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from ssh_lib import connect, put_file, put_tree, run, sudo  # noqa: E402


REMOTE_APP = "/srv/yqgl/app"
REMOTE_CLIENT = "/srv/yqgl/client"
REMOTE_DOWNLOADS = "/srv/yqgl/downloads"
REMOTE_VENV_PYTHON = "/srv/yqgl/venv/bin/python"
REMOTE_APP_OLD = "/srv/yqgl/app.old.deploy"
REMOTE_CLIENT_OLD = "/srv/yqgl/client.old.deploy"
REMOTE_DOWNLOADS_OLD = "/srv/yqgl/downloads.old.deploy"
EXCLUDE = {"__pycache__", ".pytest_cache", ".venv", "venv", ".env"}
INSTALLER_CANDIDATES = [
    ROOT / "dist" / "yqgl-client-setup.exe",
    ROOT / "yqgl-client-setup.exe",
]
CLIENT_SOURCE_ROOTS = [
    ROOT / "client-tauri" / "web-src",
    ROOT / "client-tauri" / "tailwind.config.js",
    ROOT / "client-tauri" / "postcss.config.js",
    ROOT / "client-tauri" / "web-src" / "tailwind.config.js",
    ROOT / "client-tauri" / "web-src" / "postcss.config.js",
    ROOT / "client-tauri" / "web-src" / "vite.config.ts",
    ROOT / "client-tauri" / "web-src" / "tsconfig.json",
    ROOT / "shared" / "src",
    ROOT / "shared" / "package.json",
    ROOT / "shared" / "tsconfig.json",
    ROOT / "client-tauri" / "src-tauri" / "src",
    ROOT / "client-tauri" / "src-tauri" / "capabilities",
    ROOT / "client-tauri" / "src-tauri" / "icons",
    ROOT / "client-tauri" / "src-tauri" / "build.rs",
    ROOT / "client-tauri" / "src-tauri" / "Cargo.toml",
    ROOT / "client-tauri" / "src-tauri" / "Cargo.lock",
    ROOT / "client-tauri" / "src-tauri" / "tauri.conf.json",
    ROOT / "client-tauri" / "package.json",
    ROOT / "package.json",
    ROOT / "package-lock.json",
]
CLIENT_SOURCE_EXCLUDE_DIRS = [
    ROOT / "client-tauri" / "web-src" / "dist",
]


def _is_under(path: Path, parent: Path) -> bool:
    try:
        path.relative_to(parent)
        return True
    except ValueError:
        return False


def _is_client_source_file(path: Path) -> bool:
    return path.is_file() and not any(_is_under(path, excluded) for excluded in CLIENT_SOURCE_EXCLUDE_DIRS)


def latest_client_source_mtime() -> float:
    latest = 0.0
    for root in CLIENT_SOURCE_ROOTS:
        if root.is_file():
            latest = max(latest, root.stat().st_mtime)
            continue
        if not root.is_dir():
            continue
        for path in root.rglob("*"):
            if _is_client_source_file(path):
                latest = max(latest, path.stat().st_mtime)
    return latest


def iter_client_source_files():
    for root in CLIENT_SOURCE_ROOTS:
        if root.is_file():
            yield root
            continue
        if not root.is_dir():
            continue
        for path in sorted(root.rglob("*")):
            if _is_client_source_file(path):
                yield path


def current_client_source_hash() -> str:
    digest = hashlib.sha256()
    for path in iter_client_source_files():
        rel = path.relative_to(ROOT).as_posix()
        digest.update(rel.encode("utf-8"))
        digest.update(b"\0")
        # CRLF -> LF: the CI Windows runner checks source out as CRLF while the
        # dev box is LF. Without this the hash never matches the installer's
        # sidecar (stamped on the runner) and every CI-built installer is
        # wrongly rejected as stale. Must stay in lock-step with
        # stamp_client_installer.source_hash().
        digest.update(path.read_bytes().replace(b"\r\n", b"\n"))
        digest.update(b"\0")
    return digest.hexdigest()


def installer_metadata_path(installer: Path) -> Path:
    return installer.with_name(f"{installer.name}.source.json")


def installer_is_fresh(installer: Path) -> bool:
    latest_source = latest_client_source_mtime()
    if latest_source > 0 and installer.stat().st_mtime + 2 < latest_source:
        return False
    meta_path = installer_metadata_path(installer)
    if not meta_path.exists():
        return False
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except Exception:
        return False
    if meta.get("source_hash") != current_client_source_hash():
        return False
    try:
        installer_sha = hashlib.sha256(installer.read_bytes()).hexdigest()
    except OSError:
        return False
    return meta.get("installer_sha256") == installer_sha


def find_windows_installer() -> Path | None:
    """Find a locally-built NSIS installer and publish it under the LAN name."""
    nsis_dir = ROOT / "client-tauri" / "src-tauri" / "target" / "release" / "bundle" / "nsis"
    if nsis_dir.is_dir():
        named = nsis_dir / "yqgl-client-setup.exe"
        if named.exists() and installer_is_fresh(named):
            return named
        installers = sorted(nsis_dir.glob("*-setup.exe"), key=lambda p: p.stat().st_mtime, reverse=True)
        for installer in installers:
            if installer_is_fresh(installer):
                return installer
    for candidate in INSTALLER_CANDIDATES:
        if candidate.exists() and installer_is_fresh(candidate):
            return candidate
    return None


def backup_remote_data(client) -> None:
    """Create a timestamped remote backup before code changes land."""
    print("\n== Backing up /srv/yqgl/data ==")
    sudo(
        client,
        (
            "set -euo pipefail; "
            "mkdir -p /srv/yqgl/backups; "
            "if [ -d /srv/yqgl/data ]; then "
            "ts=$(date +%Y%m%d-%H%M%S); "
            "tmp=/srv/yqgl/backups/data-$ts; "
            "mkdir -p \"$tmp\"; "
            "cp -a /srv/yqgl/data \"$tmp/data\"; "
            "if [ -f /srv/yqgl/data/yqgl.db ]; then "
            f"{REMOTE_VENV_PYTHON} - <<PY\n"
            "import sqlite3\n"
            "src = sqlite3.connect('/srv/yqgl/data/yqgl.db')\n"
            "dst = sqlite3.connect('$tmp/data/yqgl.db')\n"
            "src.backup(dst)\n"
            "dst.close(); src.close()\n"
            "PY\n"
            "rm -f \"$tmp/data/yqgl.db-wal\" \"$tmp/data/yqgl.db-shm\"; "
            "fi; "
            "tar -C \"$tmp\" -czf /srv/yqgl/backups/data-$ts.tgz data; "
            "rm -rf \"$tmp\"; "
            "ls -lh /srv/yqgl/backups/data-$ts.tgz; "
            # Keep the 10 newest backups so repeated deploys can't fill the disk.
            "ls -1t /srv/yqgl/backups/data-*.tgz 2>/dev/null | tail -n +11 | xargs -r rm -f; "
            "else echo '/srv/yqgl/data does not exist yet; backup skipped'; fi"
        ),
        timeout=900,
    )


def rollback_remote(client) -> None:
    """Best-effort rollback for staged deploy failures after directory swap."""
    sudo(
        client,
        (
            "set -euo pipefail; "
            f"if [ -e {REMOTE_APP_OLD} ]; then "
            f"rm -rf {REMOTE_APP}.failed; "
            f"if [ -e {REMOTE_APP} ]; then mv -T {REMOTE_APP} {REMOTE_APP}.failed; fi; "
            f"mv -T {REMOTE_APP_OLD} {REMOTE_APP}; "
            "fi; "
            f"if [ -e {REMOTE_CLIENT_OLD} ]; then "
            f"rm -rf {REMOTE_CLIENT}; mv -T {REMOTE_CLIENT_OLD} {REMOTE_CLIENT}; "
            "fi; "
            f"if [ -e {REMOTE_DOWNLOADS_OLD} ]; then "
            f"rm -rf {REMOTE_DOWNLOADS}; mv -T {REMOTE_DOWNLOADS_OLD} {REMOTE_DOWNLOADS}; "
            "fi; "
            "systemctl restart yqgl-web.service || true"
        ),
        check=False,
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--no-restart", action="store_true")
    parser.add_argument("--env", action="store_true", help="Also upload local app/.env")
    args = parser.parse_args()

    installer = find_windows_installer()
    if not installer:
        raise RuntimeError(
            "fresh Windows installer not found; run "
            "`npm run tauri:build --workspace=client-tauri` before deploying"
        )

    client = connect()
    rollback_needed = False
    try:
        backup_remote_data(client)

        print(f"== Uploading app/ → {REMOTE_APP} ==")
        local_app = ROOT / "app"
        if not local_app.exists():
            raise RuntimeError(f"local {local_app} does not exist")
        remote_app_stage = f"{REMOTE_APP}.new"
        sudo(client, f"rm -rf {remote_app_stage} && mkdir -p {remote_app_stage} && chown -R mycyg:mycyg {remote_app_stage}")
        n = put_tree(client, local_app, remote_app_stage, exclude=EXCLUDE)
        sudo(
            client,
            f"set -euo pipefail; "
            f"if [ -f {REMOTE_APP}/.env ]; then cp {REMOTE_APP}/.env {remote_app_stage}/.env; chmod 600 {remote_app_stage}/.env; fi; "
            f"rm -rf {REMOTE_APP_OLD}; "
            f"if [ -e {REMOTE_APP} ]; then mv -T {REMOTE_APP} {REMOTE_APP_OLD}; fi; "
            f"mv -T {remote_app_stage} {REMOTE_APP} || (if [ -e {REMOTE_APP_OLD} ]; then mv -T {REMOTE_APP_OLD} {REMOTE_APP}; fi; exit 1); "
            f"chown -R mycyg:mycyg {REMOTE_APP}",
        )
        print(f"uploaded {n} files")
        rollback_needed = True

        print(f"\n== Uploading client/ → {REMOTE_CLIENT} ==")
        local_client = ROOT / "client"
        if not local_client.exists():
            raise RuntimeError(f"local {local_client} does not exist")
        remote_client_stage = f"{REMOTE_CLIENT}.new"
        sudo(client, f"rm -rf {remote_client_stage} && mkdir -p {remote_client_stage} && chown -R mycyg:mycyg {remote_client_stage}")
        n = put_tree(client, local_client, remote_client_stage, exclude=EXCLUDE)
        sudo(
            client,
            f"set -euo pipefail; "
            f"rm -rf {REMOTE_CLIENT_OLD}; "
            f"if [ -e {REMOTE_CLIENT} ]; then mv -T {REMOTE_CLIENT} {REMOTE_CLIENT_OLD}; fi; "
            f"mv -T {remote_client_stage} {REMOTE_CLIENT} || (if [ -e {REMOTE_CLIENT_OLD} ]; then mv -T {REMOTE_CLIENT_OLD} {REMOTE_CLIENT}; fi; exit 1); "
            f"chown -R mycyg:mycyg {REMOTE_CLIENT}",
        )
        print(f"uploaded {n} client files")

        print(f"\n== Ensuring downloads dir → {REMOTE_DOWNLOADS} ==")
        sudo(
            client,
            f"set -euo pipefail; rm -rf {REMOTE_DOWNLOADS_OLD}; "
            f"if [ -e {REMOTE_DOWNLOADS} ]; then cp -a {REMOTE_DOWNLOADS} {REMOTE_DOWNLOADS_OLD}; fi; "
            f"mkdir -p {REMOTE_DOWNLOADS} && chown -R mycyg:mycyg {REMOTE_DOWNLOADS}",
        )
        put_file(client, installer, f"{REMOTE_DOWNLOADS}/yqgl-client-setup.exe", mode=0o644)
        put_file(
            client,
            installer_metadata_path(installer),
            f"{REMOTE_DOWNLOADS}/yqgl-client-setup.exe.source.json",
            mode=0o644,
        )
        print(f"uploaded Windows installer: {installer}")

        if args.env:
            env_local = local_app / ".env"
            if not env_local.exists():
                raise RuntimeError("app/.env not found locally; create it from .env.example")
            put_file(client, env_local, f"{REMOTE_APP}/.env", mode=0o600)
            print("uploaded app/.env (mode 600)")

        if not args.no_restart:
            print("\n== Restarting yqgl-web ==")
            sudo(client, "systemctl restart yqgl-web.service")
            # Poll health with retries — uvicorn needs a few seconds to bind a
            # fresh socket after restart. The old single `sleep 1 && curl` raced
            # the boot and false-tripped the rollback below on EVERY deploy
            # (curl rc=7 before the worker was listening).
            run(client, "for i in $(seq 1 20); do curl -fsS http://127.0.0.1:8080/api/health >/dev/null 2>&1 && { echo 'health ok'; exit 0; }; sleep 1; done; echo 'health check failed after 20s'; exit 1")
        sudo(client, f"rm -rf {REMOTE_APP_OLD} {REMOTE_CLIENT_OLD} {REMOTE_DOWNLOADS_OLD}", check=False)
        rollback_needed = False
    except Exception:
        if rollback_needed:
            rollback_remote(client)
        raise
    finally:
        client.close()


if __name__ == "__main__":
    main()
