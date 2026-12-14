"""Launch the TriBody cockpit: make sure the server is up, then open the browser.

Idempotent: if something already listens on the configured port, it only opens
the browser. Otherwise it starts `python -m tribody serve` as a detached process
(see scripts/serve_detached.py) and polls until the port answers.
"""

from __future__ import annotations

import argparse
import socket
import subprocess
import sys
import time
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOST = "127.0.0.1"
DEFAULT_PORT = 8765
WAIT_SECONDS = 40


def port_from_config() -> int:
    try:
        import json

        cfg = (ROOT / "data" / "config.json").read_text(encoding="utf-8")
        return int(json.loads(cfg).get("server", {}).get("port", DEFAULT_PORT))
    except Exception:
        return DEFAULT_PORT


def is_up(port: int) -> bool:
    with socket.socket() as sock:
        sock.settimeout(1.0)
        return sock.connect_ex((HOST, port)) == 0


def spawn_server() -> None:
    flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    log = ROOT / "logs" / "serve.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    with open(log, "ab") as out:
        subprocess.Popen(
            [sys.executable, "-m", "tribody", "serve"],
            cwd=str(ROOT),
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=subprocess.STDOUT,
            creationflags=flags,
            close_fds=True,
        )


def main() -> int:
    parser = argparse.ArgumentParser(description="Start the TriBody server if needed, then open the cockpit.")
    parser.add_argument("--no-open", action="store_true", help="start the server only; do not open a browser")
    args = parser.parse_args()

    port = port_from_config()
    url = f"http://{HOST}:{port}/"
    if not is_up(port):
        print("TriBody: starting server ...")
        spawn_server()
        deadline = time.time() + WAIT_SECONDS
        while time.time() < deadline:
            if is_up(port):
                break
            time.sleep(0.5)
        else:
            print("TriBody: server did not come up; check logs/serve.log", file=sys.stderr)
            return 1
    else:
        print("TriBody: server already running.")
    if args.no_open:
        print(f"TriBody: serving {url}")
        return 0
    print(f"TriBody: opening {url}")
    webbrowser.open(url)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())