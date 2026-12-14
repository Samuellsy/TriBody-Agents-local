"""Start `python -m tribody serve` as a console-detached background process.

Why this exists (local addition to TriBody-Agents-local):
on Windows, a plain `start`/WMI/`Start-Process` launch stays attached to the
parent console, so a Ctrl+C aimed at that console tears the server down.
DETACHED_PROCESS gives the server its own (absent) console, so it survives.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    log = root / "logs" / "serve.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    with open(log, "ab") as out:
        proc = subprocess.Popen(
            [sys.executable, "-m", "tribody", "serve"],
            cwd=str(root),
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=subprocess.STDOUT,
            creationflags=flags,
            close_fds=True,
        )
    print(proc.pid)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())