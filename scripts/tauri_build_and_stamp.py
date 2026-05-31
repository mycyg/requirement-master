"""Run `tauri build` with forwarded args, then stamp Windows NSIS output."""
from __future__ import annotations

import subprocess
import sys
import os
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

import stamp_client_installer  # noqa: E402


def main() -> None:
    npx = "npx.cmd" if os.name == "nt" else "npx"
    build_started = time.time()
    subprocess.run([npx, "tauri", "build", *sys.argv[1:]], check=True)
    if any(arg in {"--help", "-h", "--version", "-V"} for arg in sys.argv[1:]):
        return
    try:
        installer = stamp_client_installer.find_latest_installer()
    except FileNotFoundError as exc:
        print(f"skip installer stamp: {exc}")
        return
    if installer.stat().st_mtime + 2 < build_started:
        print(f"skip installer stamp: no NSIS installer produced by this build ({installer})")
        return
    stamp_client_installer.main(installer)


if __name__ == "__main__":
    main()
