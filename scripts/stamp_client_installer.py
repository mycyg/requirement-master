"""Stamp the freshly built Tauri/NSIS installer with the current source hash.

`scripts/deploy.py` only publishes installers whose sidecar hash matches the
current client sources. That prevents an old installer copied into a fresh path
from being treated as a current build just because its filesystem mtime is new.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path

# Force UTF-8 stdout/stderr so printing a Chinese installer filename on a Windows
# cp1252 console can't UnicodeEncodeError (would kill the CI build mid-stamp).
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

ROOT = Path(__file__).resolve().parent.parent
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


def _is_source_file(path: Path) -> bool:
    return path.is_file() and not any(_is_under(path, excluded) for excluded in CLIENT_SOURCE_EXCLUDE_DIRS)


def iter_source_files():
    for root in CLIENT_SOURCE_ROOTS:
        if root.is_file():
            yield root
            continue
        if not root.is_dir():
            continue
        for path in sorted(root.rglob("*")):
            if _is_source_file(path):
                yield path


def _normalized_bytes(path: Path) -> bytes:
    # Normalize CRLF -> LF so the source hash is line-ending-agnostic. GitHub's
    # windows-latest runner checks the source out as CRLF while the dev box is
    # LF; an un-normalized hash would never match across the two, so deploy.py
    # rejected every CI-built installer as "stale" (needing a manual re-stamp).
    # Binary files (icons) are stored identically by git on both ends, so the
    # replace is a harmless no-op for matching there.
    return path.read_bytes().replace(b"\r\n", b"\n")


def source_hash() -> str:
    digest = hashlib.sha256()
    for path in iter_source_files():
        digest.update(path.relative_to(ROOT).as_posix().encode("utf-8"))
        digest.update(b"\0")
        digest.update(_normalized_bytes(path))
        digest.update(b"\0")
    return digest.hexdigest()


def find_latest_installer(*, root: Path = ROOT, include_legacy_candidates: bool = False) -> Path:
    nsis_dir = root / "client-tauri" / "src-tauri" / "target" / "release" / "bundle" / "nsis"
    candidates = list(nsis_dir.glob("*-setup.exe")) if nsis_dir.is_dir() else []
    if include_legacy_candidates:
        candidates.extend([
            root / "dist" / "yqgl-client-setup.exe",
            root / "yqgl-client-setup.exe",
        ])
    candidates = [path for path in candidates if path.exists()]
    if not candidates:
        if os.name != "nt":
            raise FileNotFoundError("no Windows NSIS installer on this platform")
        raise SystemExit("no Windows NSIS installer found to stamp")
    return max(candidates, key=lambda path: path.stat().st_mtime)


def main(installer_path: str | Path | None = None) -> None:
    try:
        if installer_path is not None:
            installer = Path(installer_path)
            if not installer.exists():
                raise SystemExit(f"installer not found: {installer}")
        else:
            argv = sys.argv[1:]
            include_legacy = False
            if "--include-legacy-candidates" in argv:
                include_legacy = True
                argv.remove("--include-legacy-candidates")
            installer = Path(argv[0]) if argv else find_latest_installer(include_legacy_candidates=include_legacy)
            if not installer.exists():
                raise SystemExit(f"installer not found: {installer}")
    except FileNotFoundError as exc:
        print(f"skip installer stamp: {exc}")
        return
    meta = {
        "source_hash": source_hash(),
        "installer_sha256": hashlib.sha256(installer.read_bytes()).hexdigest(),
    }
    out = installer.with_name(f"{installer.name}.source.json")
    out.write_text(json.dumps(meta, indent=2, sort_keys=True), encoding="utf-8")
    print(f"stamped {installer} -> {out}")


if __name__ == "__main__":
    main()
