from __future__ import annotations

import http.server
import hashlib
import json
import os
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent


def _get(url: str, method: str = "GET", timeout: int = 10) -> tuple[int, bytes]:
    req = urllib.request.Request(url, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def _peek(url: str) -> tuple[int, bytes]:
    req = urllib.request.Request(url, headers={"Range": "bytes=0-0"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.read(1)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(1)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _verify_installer_sidecar(base: str) -> None:
    status, installer = _get(f"{base}/downloads/yqgl-client-setup.exe", timeout=60)
    if status != 200 or not installer:
        raise SystemExit(f"/downloads/yqgl-client-setup.exe returned {status} or no bytes")
    status, raw_meta = _get(f"{base}/downloads/yqgl-client-setup.exe.source.json")
    if status != 200:
        raise SystemExit(f"/downloads/yqgl-client-setup.exe.source.json returned {status}")
    try:
        meta = json.loads(raw_meta.decode("utf-8"))
    except json.JSONDecodeError as exc:
        raise SystemExit(f"installer source sidecar is invalid JSON: {exc}") from exc
    expected = str(meta.get("installer_sha256") or "").strip().lower()
    if not expected:
        raise SystemExit("installer sidecar missing installer_sha256")
    actual = _sha256_bytes(installer)
    if actual.lower() != expected:
        raise SystemExit(f"installer sha256 mismatch: sidecar={expected}, actual={actual}")


def _manifest_sidecar_staleness_smoke() -> None:
    app_path = str(ROOT / "app")
    if app_path not in sys.path:
        sys.path.insert(0, app_path)
    import main as app_main

    with tempfile.TemporaryDirectory(prefix="yqgl-manifest-sidecar-") as tmp:
        installer = Path(tmp) / "yqgl-client-setup.exe"
        installer.write_bytes(b"fresh installer bytes\n")
        stale_hash = hashlib.sha256(b"old installer bytes\n").hexdigest()
        app_main._download_source_key(installer)
        installer.with_name(f"{installer.name}.source.json").write_text(
            json.dumps({"installer_sha256": stale_hash, "source_hash": "stale-source"}),
            encoding="utf-8",
        )
        actual_hash = hashlib.sha256(installer.read_bytes()).hexdigest()
        key = app_main._download_source_key(installer)
        if key != f"sha256:{actual_hash}":
            raise SystemExit(f"manifest trusted stale sidecar hash: {key}")


def _stamp_prefers_nsis_over_legacy_smoke() -> None:
    import stamp_client_installer

    with tempfile.TemporaryDirectory(prefix="yqgl-stamp-nsis-") as tmp:
        root = Path(tmp)
        nsis_dir = root / "client-tauri" / "src-tauri" / "target" / "release" / "bundle" / "nsis"
        nsis_dir.mkdir(parents=True)
        nsis = nsis_dir / "需求管理大师_0.2.0_x64-setup.exe"
        nsis.write_bytes(b"fresh nsis installer\n")
        legacy_dir = root / "dist"
        legacy_dir.mkdir()
        legacy = legacy_dir / "yqgl-client-setup.exe"
        legacy.write_bytes(b"stale legacy installer\n")
        now = time.time()
        os.utime(nsis, (now, now))
        os.utime(legacy, (now + 60, now + 60))
        picked = stamp_client_installer.find_latest_installer(root=root)
        if picked != nsis:
            raise SystemExit(f"stamp selected non-NSIS installer: {picked}")


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _remote_smoke(base: str) -> None:
    base = base.rstrip("/")
    status, raw = _get(f"{base}/api/downloads/manifest")
    if status != 200:
        raise SystemExit(f"manifest returned {status}")
    manifest = json.loads(raw.decode("utf-8"))
    if not manifest.get("available"):
        raise SystemExit("remote downloads manifest reports no available client")
    status, body = _get(f"{base}/client/install.ps1")
    if status != 200 or b"yqgl-client-setup.exe" not in body:
        raise SystemExit(f"/client/install.ps1 returned {status} or unexpected body")
    status, sample = _peek(f"{base}/downloads/yqgl-client-setup.exe")
    if status >= 400 or not sample:
        raise SystemExit(f"/downloads/yqgl-client-setup.exe returned {status} or no bytes")
    _verify_installer_sidecar(base)
    print("remote client download smoke ok")


def _local_smoke() -> None:
    _manifest_sidecar_staleness_smoke()
    _stamp_prefers_nsis_over_legacy_smoke()
    _deploy_installer_freshness_smoke()
    with tempfile.TemporaryDirectory(prefix="yqgl-install-smoke-") as tmp:
        tmp_path = Path(tmp)
        web_root = tmp_path / "www"
        client_dir = web_root / "client"
        downloads_dir = web_root / "downloads"
        client_dir.mkdir(parents=True)
        downloads_dir.mkdir(parents=True)
        (client_dir / "install.ps1").write_bytes((ROOT / "client" / "install-client.ps1").read_bytes())
        fake_installer = b"fake installer for smoke\n"
        (downloads_dir / "yqgl-client-setup.exe").write_bytes(fake_installer)
        (downloads_dir / "yqgl-client-setup.exe.source.json").write_text(
            json.dumps({"installer_sha256": _sha256_bytes(fake_installer), "source_hash": "local-smoke"}),
            encoding="utf-8",
        )

        class Handler(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return

        port = _free_port()
        handler = lambda *args, **kwargs: Handler(*args, directory=str(web_root), **kwargs)
        with socketserver.TCPServer(("127.0.0.1", port), handler) as httpd:
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            base = f"http://127.0.0.1:{port}"
            for path in ("/client/install.ps1", "/downloads/yqgl-client-setup.exe", "/downloads/yqgl-client-setup.exe.source.json"):
                status, body = _get(f"{base}{path}")
                if status != 200:
                    raise SystemExit(f"{path} returned {status}")
                if path.endswith(".exe") and body != fake_installer:
                    raise SystemExit("installer body mismatch")
            _verify_installer_sidecar(base)
            config_dir = tmp_path / "config"
            temp_dir = tmp_path / "temp"
            temp_dir.mkdir()
            env = os.environ.copy()
            env.update({
                "YQGL_SERVER": base,
                "YQGL_SKIP_INSTALL": "1",
                "YQGL_CONFIG_DIR": str(config_dir),
                "TEMP": str(temp_dir),
                "TMP": str(temp_dir),
            })
            script = ROOT / "client" / "install-client.ps1"
            proc = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(script),
                ],
                env=env,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=30,
            )
            if proc.returncode != 0:
                raise SystemExit(proc.stdout)
            if not (temp_dir / "yqgl-client-setup.exe").exists():
                raise SystemExit("install script did not download installer")
            config_path = config_dir / "config.json"
            if not config_path.exists():
                raise SystemExit("install script did not write config.json")
            raw_config = config_path.read_bytes()
            if raw_config.startswith(b"\xef\xbb\xbf"):
                raise SystemExit("install script wrote config.json with UTF-8 BOM")
            config = json.loads(raw_config.decode("utf-8"))
            if config.get("server_url") != base:
                raise SystemExit("install script config server_url mismatch")
            if config.get("sync_root") != r"D:\工作需求":
                raise SystemExit("install script config sync_root mismatch")
            if config.get("drive_sync_root") != r"D:\工作需求\项目网盘":
                raise SystemExit("install script config drive_sync_root mismatch")
            httpd.shutdown()
    print("client install smoke ok")


def _deploy_installer_freshness_smoke() -> None:
    import deploy

    old_root = deploy.ROOT
    old_roots = list(deploy.CLIENT_SOURCE_ROOTS)
    old_excludes = list(deploy.CLIENT_SOURCE_EXCLUDE_DIRS)
    try:
        with tempfile.TemporaryDirectory(prefix="yqgl-deploy-fresh-") as tmp:
            root = Path(tmp)
            source_dir = root / "client-tauri" / "web-src" / "src"
            source_dir.mkdir(parents=True)
            (source_dir / "App.tsx").write_text("export const App = 1;\n", encoding="utf-8")
            dist_dir = root / "client-tauri" / "web-src" / "dist"
            dist_dir.mkdir(parents=True)
            deploy.ROOT = root
            deploy.CLIENT_SOURCE_ROOTS = [source_dir]
            deploy.CLIENT_SOURCE_EXCLUDE_DIRS = [dist_dir]
            installer = root / "fake-setup.exe"
            installer.write_bytes(b"fake installer freshness smoke\n")
            meta = {
                "source_hash": deploy.current_client_source_hash(),
                "installer_sha256": hashlib.sha256(installer.read_bytes()).hexdigest(),
            }
            deploy.installer_metadata_path(installer).write_text(json.dumps(meta), encoding="utf-8")
            installer_time = max(time.time(), deploy.latest_client_source_mtime() + 5)
            os.utime(installer, (installer_time, installer_time))
            probe = dist_dir / "__freshness_smoke.tmp"
            probe.write_text("generated build output; not client source\n", encoding="utf-8")
            future_time = installer_time + 60
            os.utime(probe, (future_time, future_time))
            if not deploy.installer_is_fresh(installer):
                raise SystemExit("deploy freshness treated client-tauri/web-src/dist as source")
    finally:
        deploy.ROOT = old_root
        deploy.CLIENT_SOURCE_ROOTS = old_roots
        deploy.CLIENT_SOURCE_EXCLUDE_DIRS = old_excludes


def main() -> None:
    base = os.environ.get("YQGL_SMOKE_CLIENT_BASE", "").strip()
    if base:
        _remote_smoke(base)
    else:
        _local_smoke()


if __name__ == "__main__":
    main()
