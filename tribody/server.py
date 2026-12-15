"""Zero-dependency HTTP server for the TriBody Web App, 3D Orbital HUD, and LAN supervision."""

from __future__ import annotations

import atexit
import datetime as dt
import errno
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from .collectors import InboxCollector, collect_local_sessions_metadata
from .codex_context import CodexContextCache
from .config import _configure_console_utf8, load_config, repo_root, resolve_data_dir, save_config
from .demo import build_demo_snapshot, build_demo_tokens
from .executor import latest_run_trace
from .hub_trace import latest_hub_trace
from .orbit import project_orbit
from .routing import evaluate_routing, reserve_advisor_gate
from .public_progress import local_progress
from .store import TriBodyStore, utc_now
from .task_scope import derive_task_scope
from .titles import summarize_task_title
from .practical import (
    build_cost_report,
    derive_anomalies,
    load_settings,
    acknowledge_anomaly,
    recommend_dispatch,
    record_cost_event,
    run_auto_verification,
    save_settings,
    DEFAULT_SETTINGS,
)
from .supervision import build_supervision


MODEL_METRICS_FILE = "model-metrics.json"
MODEL_METRICS_SCRIPT = Path("scripts") / "model_metrics.cjs"
LOCAL_OVERLAY_FILE = "dsh-headless.local.yml"
MIN_NODE_MAJOR = 24
# The collector republishes every 5s and declares a 20s stale window.
METRICS_FRESH_SECONDS = 20
METRICS_LISTEN_HOST = "127.0.0.1"
METRICS_LISTEN_PORT = 8765


def project_default_data_dir() -> Path:
    """Return this checkout's real default runtime directory."""
    return (repo_root() / "data").resolve()


def metrics_local_context_allowed(
    data_dir: Path,
    demo_mode: bool,
    listen_host: str,
    listen_port: int,
) -> bool:
    """True only for this checkout's live, loopback-only 8765 service."""
    if demo_mode:
        return False
    if str(listen_host or "").strip().lower() != METRICS_LISTEN_HOST:
        return False
    try:
        if int(listen_port) != METRICS_LISTEN_PORT:
            return False
    except (TypeError, ValueError):
        return False
    try:
        resolved = Path(data_dir).expanduser().resolve()
        default = project_default_data_dir()
    except (OSError, RuntimeError, ValueError):
        return False
    if resolved != default:
        return False
    return (resolved / LOCAL_OVERLAY_FILE).is_file()


def metrics_snapshot_is_fresh(
    path: Path,
    now: dt.datetime | None = None,
    fresh_seconds: int = METRICS_FRESH_SECONDS,
) -> bool:
    """A snapshot is fresh only when its own generated_at is recent enough."""
    try:
        payload = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(payload, dict) or payload.get("schema_version") != 1:
        return False
    generated_at = payload.get("generated_at")
    if not isinstance(generated_at, str) or not generated_at.strip():
        return False
    try:
        stamp = dt.datetime.fromisoformat(generated_at.strip().replace("Z", "+00:00"))
    except ValueError:
        return False
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=dt.timezone.utc)
    current = now or dt.datetime.now(dt.timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=dt.timezone.utc)
    age = (current - stamp.astimezone(dt.timezone.utc)).total_seconds()
    limit = max(0, int(fresh_seconds))
    reported = payload.get("stale_after_sec")
    if isinstance(reported, (int, float)) and reported > 0:
        limit = min(limit, int(reported))
    return abs(age) <= limit


def node_major_version(executable: str) -> int | None:
    """Return the major version of a Node executable, or None if unusable."""
    try:
        completed = subprocess.run(
            [str(executable), "--version"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
            creationflags=_no_window_creationflags(),
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    output = completed.stdout or ""
    text = output if isinstance(output, str) else output.decode("utf-8", errors="replace")
    match = re.search(r"v?(\d+)\.", text)
    return int(match.group(1)) if match else None


def find_compatible_node() -> str | None:
    """Find Node 24+ on PATH; never guesses at locations inside a user profile."""
    seen: set[str] = set()
    for name in ("node", "node.exe", "nodejs"):
        executable = shutil.which(name)
        if not executable:
            continue
        key = os.path.normcase(str(Path(executable).resolve()))
        if key in seen:
            continue
        seen.add(key)
        major = node_major_version(executable)
        if major is not None and major >= MIN_NODE_MAJOR:
            return executable
    return None


def _no_window_creationflags() -> int:
    if os.name == "nt":
        return int(getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return 0


class ModelMetricsSupervisor:
    """Owns the optional live collector child process for one server run."""

    def __init__(
        self,
        *,
        repo_dir: Path,
        data_dir: Path,
        web_dir: Path,
        demo_mode: bool,
        listen_host: str,
        listen_port: int,
    ) -> None:
        self.repo_dir = Path(repo_dir)
        self.data_dir = Path(data_dir)
        self.web_dir = Path(web_dir)
        self.demo_mode = demo_mode
        self.listen_host = listen_host
        self.listen_port = listen_port
        self._process: subprocess.Popen[bytes] | None = None
        self._lock = threading.Lock()
        self._atexit_registered = False

    @property
    def metrics_path(self) -> Path:
        return self.web_dir / MODEL_METRICS_FILE

    @property
    def running(self) -> bool:
        process = self._process
        return process is not None and process.poll() is None

    def start_if_needed(self) -> str:
        """Start the collector when every local-only precondition holds."""
        with self._lock:
            if self.running:
                return "running"
            if not metrics_local_context_allowed(
                self.data_dir, self.demo_mode, self.listen_host, self.listen_port
            ):
                return "disabled"
            if metrics_snapshot_is_fresh(self.metrics_path):
                return "fresh"
            script = self.repo_dir / MODEL_METRICS_SCRIPT
            if not script.is_file():
                return "collector_missing"
            node = find_compatible_node()
            if not node:
                return "node_unavailable"
            argv = [
                node,
                str(script),
                f"--project={self.repo_dir.resolve()}",
                f"--out={self.metrics_path.resolve()}",
                f"--server=http://127.0.0.1:{self.listen_port}",
            ]
            try:
                process = subprocess.Popen(
                    argv,
                    cwd=str(self.repo_dir.resolve()),
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    close_fds=True,
                    creationflags=_no_window_creationflags(),
                )
            except (OSError, ValueError, subprocess.SubprocessError):
                return "spawn_failed"
            self._process = process
            if not self._atexit_registered:
                atexit.register(self.stop)
                self._atexit_registered = True
            return "started"

    def stop(self) -> None:
        """Terminate the collector child; safe to call more than once."""
        with self._lock:
            process = self._process
            self._process = None
        if process is None:
            return
        try:
            if process.poll() is None:
                process.terminate()
        except OSError:
            pass
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                process.kill()
            except OSError:
                pass
            try:
                process.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                pass
        except OSError:
            pass


def discover_lan_ips() -> list[str]:
    """Return non-loopback IPv4 LAN addresses using Python stdlib only."""
    ips: list[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 80))
            ip = s.getsockname()[0]
            if ip and not ip.startswith(("127.", "169.254.")):
                ips.append(ip)
    except OSError:
        pass
    resolved_ips: list[str] = []

    def resolve_hostname() -> None:
        try:
            host = socket.gethostname()
            for info in socket.getaddrinfo(host, None, socket.AF_INET):
                ip = info[4][0]
                if ip and not ip.startswith(("127.", "169.254.")) and ip not in resolved_ips:
                    resolved_ips.append(ip)
        except OSError:
            pass

    # Hostname/mDNS resolution can hang offline; never hold up the HTTP response.
    resolver = threading.Thread(target=resolve_hostname, daemon=True)
    resolver.start()
    resolver.join(timeout=0.5)
    if not resolver.is_alive():
        ips.extend(ip for ip in resolved_ips if ip not in ips)
    # A late resolver only touches its private list, not the returned snapshot.
    return ips


class TriBodyApp:
    """Shared application state for the HTTP server."""

    def __init__(
        self,
        data_dir: Path,
        demo_mode: bool = False,
        listen_host: str = "127.0.0.1",
        listen_port: int = 8765,
        read_only_lan: bool = False,
        codex_home: Path | None = None,
    ) -> None:
        self.data_dir = data_dir
        self.store = TriBodyStore(data_dir)
        self.inbox = InboxCollector(self.store)
        self.web_dir = repo_root() / "web"
        self.assets_dir = repo_root() / "assets"
        self.demo_mode = demo_mode
        self.listen_host = listen_host
        self.listen_port = listen_port
        self.read_only_lan = read_only_lan
        # Numeric-only fallback for an older resident collector.  It is warmed
        # lazily and only consulted after every local/loopback guard passes.
        self.codex_context = CodexContextCache(home=codex_home)

    @property
    def model_metrics_path(self) -> Path:
        return self.web_dir / MODEL_METRICS_FILE

    def metrics_local_only(self) -> bool:
        return metrics_local_context_allowed(
            self.data_dir, self.demo_mode, self.listen_host, self.listen_port
        )

    def is_model_metrics_artifact(self, path: Path) -> bool:
        """Match the canonical snapshot, its temp files, and filesystem aliases."""
        target = self.model_metrics_path
        normalized = path.name.lower().rstrip(" .").replace("_", "-")
        if "model-metrics" in normalized:
            return True
        try:
            resolved = path.resolve()
            resolved_name = resolved.name.lower().rstrip(" .").replace("_", "-")
            if "model-metrics" in resolved_name or resolved == target.resolve():
                return True
        except (OSError, RuntimeError, ValueError):
            pass
        try:
            if target.is_file() and path.is_file():
                left = path.stat()
                right = target.stat()
                if left.st_ino and right.st_ino:
                    return (left.st_dev, left.st_ino) == (right.st_dev, right.st_ino)
        except OSError:
            pass
        return False

    def is_canonical_model_metrics(self, path: Path) -> bool:
        """Only the exact snapshot filename at the exact web path is canonical."""
        if path.name.lower().rstrip(" .") != MODEL_METRICS_FILE:
            return False
        try:
            return path.resolve() == self.model_metrics_path.resolve()
        except (OSError, RuntimeError, ValueError):
            return False

    def snapshot(
        self,
        force_demo: bool | None = None,
        lang: str | None = None,
        task_id: str | None = None,
        local_client: bool = False,
    ) -> dict[str, Any]:
        use_demo = self.demo_mode if force_demo is None else force_demo
        config = self.store.get_config()
        if use_demo:
            snap = build_demo_snapshot(config, lang=lang)
        else:
            self.inbox.poll()
            collect_local_sessions_metadata(self.store)
            quotas = self.store.get_quotas()
            gates = self.store.get_gates(limit=100)
            routing = evaluate_routing(quotas, gates, config)
            tasks = [self.public_task(task) for task in self.store.get_tasks()]
            snap = {
                "is_demo": False,
                "server_time": utc_now(),
                "config": config,
                "quotas": quotas,
                "routing": routing,
                "tasks": tasks,
                "decisions": self.store.get_decisions(),
                "sessions": self.store.get_sessions(),
                "dispatches": self.store.get_dispatches(limit=24),
                "gates": list(reversed(gates[-20:])),
            }
        snap["tasks"] = [self.public_task(task) for task in snap.get("tasks", []) if isinstance(task, dict)]
        snap["practical"] = self.practical_snapshot(
            snap.get("tasks", []),
            snap.get("dispatches", []),
            snap.get("quotas", {}),
            use_demo,
            local_client=local_client,
        )
        snap["task_scope"] = derive_task_scope(snap.get("tasks", []), selected_task_id=task_id)
        snap["orbit"] = project_orbit(snap)
        # Live executor trace: what the model is doing right now (turns, steps,
        # tool calls), so the cockpit can stream the process instead of only
        # reporting the final receipt.
        snap["run_trace"] = None if use_demo else latest_run_trace(self.store.data_dir)
        if local_client and not use_demo:
            snap["codex_progress"] = local_progress(self.store.data_dir, {t.get("task_id") for t in snap["tasks"]})
        # Stage messages from the Hub model itself (Codex commentary /
        # Antigravity thinking+focus). Local loopback only, never persisted.
        hub_allowed = bool(local_client and not use_demo and self.metrics_local_only())
        scope_info = snap.get("task_scope") or {}
        hub_provider = scope_info.get("hub_model") or ((config.get("roles") or {}).get("hub") or {}).get("provider") or ""
        snap["hub_trace"] = latest_hub_trace(
            self.store.data_dir,
            snap.get("tasks", []),
            snap.get("dispatches", []),
            scope_info,
            snap.get("codex_progress") or {},
            allowed=hub_allowed,
            preferred_provider=str(hub_provider),
        )
        return snap

    @staticmethod
    def public_task(task: dict[str, Any]) -> dict[str, Any]:
        """Strip local paths and verification command text from API-visible tasks."""
        out = {
            key: value
            for key, value in task.items()
            if key not in ("workspace", "checks", "verification_plan", "run_ids")
        }
        auto = out.get("auto_accept")
        # A one-line name for lists/cards; the full brief stays in `title` so
        # the UI can expand it on demand.
        out["summary"] = summarize_task_title(out.get("title") or "")
        if not out["summary"]:
            # Legacy briefs stored the template row as the title; show project
            # plus task id instead of an empty name.
            project = str(out.get("project") or "").strip()
            tid = str(out.get("task_id") or "").strip()
            out["summary"] = " · ".join(part for part in (project, tid) if part) or "未命名任务"
        if isinstance(auto, dict):
            evidence = auto.get("evidence") if isinstance(auto.get("evidence"), dict) else {}
            out["auto_accept"] = {
                key: auto.get(key)
                for key in ("attempt_key", "status", "at", "retry_count", "not_supervisor_review")
                if key in auto
            }
            if evidence:
                out["auto_accept"]["evidence"] = {
                    key: evidence.get(key)
                    for key in ("verdict", "receipt_hash", "checks_count", "results_ok", "verified_at", "not_supervisor_review")
                    if key in evidence
                }
        history = out.get("auto_accept_history")
        if isinstance(history, list):
            out["auto_accept_history"] = [
                {
                    key: item.get(key)
                    for key in ("attempt_key", "status", "at", "retry_count", "not_supervisor_review")
                    if key in item
                }
                for item in history[-10:]
                if isinstance(item, dict)
            ]
        return out

    @staticmethod
    def _context_unavailable(reason: str) -> dict[str, Any]:
        return {
            "available": False,
            "reason": reason,
            "primary": None,
            "models": {},
        }

    def _v4_context(self) -> dict[str, Any]:
        """Numeric-only DeepSeek fields from the canonical local snapshot."""
        base = {"model": "v4", "label": "DeepSeek", "source": "local_model_metrics_token_count_only"}
        path = self.model_metrics_path
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {**base, "available": False, "reason": "no_metrics"}
        if not isinstance(payload, dict) or payload.get("schema_version") != 1:
            return {**base, "available": False, "reason": "invalid_metrics"}
        activity = ((payload.get("models") or {}).get("v4") or {}).get("activity")
        if not isinstance(activity, dict):
            return {**base, "available": False, "reason": "no_dsh_activity"}

        def num(key: str) -> int | None:
            value = activity.get(key)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
                return None
            return int(value)

        context_tokens = num("context_tokens")
        context_window = num("context_window")
        pct = None
        if context_tokens is not None and context_window:
            pct = round(min(100.0, context_tokens / context_window * 100), 1)
        return {
            **base,
            "available": True,
            "updated_at": payload.get("generated_at"),
            "context_tokens": context_tokens,
            "context_window": context_window,
            "context_pct": pct,
            "context_estimated": bool(activity.get("context_estimated")) if pct is not None else None,
            "session_cumulative_tokens": num("tokens"),
            "cache_read_tokens": num("cache_read_tokens"),
            "cache_hit_pct": (
                activity.get("cache_hit_pct")
                if isinstance(activity.get("cache_hit_pct"), (int, float))
                else None
            ),
            "state": (
                activity.get("state")
                if activity.get("state") in ("running", "idle", "unknown")
                else "unknown"
            ),
        }

    def local_context(self, *, local_client: bool = False) -> dict[str, Any]:
        """Return numeric context values only for an authorized local request.

        The fail-closed default is deliberate: LAN clients, demo mode, custom
        data directories and non-loopback services never reach the readers.
        """
        if not local_client:
            return self._context_unavailable("non_loopback_client")
        if not self.metrics_local_only():
            return self._context_unavailable("local_only_guard")
        astra = self.codex_context.get()
        v4 = self._v4_context()
        models = {"astra": astra, "v4": v4}
        available = any(bool(entry.get("available")) for entry in models.values())
        primary = None
        if astra.get("context_pct") is not None:
            primary = "astra"
        elif v4.get("context_pct") is not None:
            primary = "v4"
        elif astra.get("available"):
            primary = "astra"
        elif v4.get("available"):
            primary = "v4"
        reason = None
        if not available:
            reason = astra.get("reason") or v4.get("reason") or "unknown"
        context = {
            "available": available,
            "primary": primary,
            "source": (
                astra.get("source")
                if astra.get("available")
                else (v4.get("source") if v4.get("available") else None)
            ),
            "updated_at": astra.get("updated_at") or v4.get("updated_at"),
            "reason": reason,
            "models": models,
            # Convenience aliases for callers that need one named model.
            "astra": astra,
            "v4": v4,
        }
        primary_entry = models.get(primary) if primary else None
        if isinstance(primary_entry, dict):
            for key in (
                "context_tokens", "context_window", "context_pct", "context_estimated",
                "session_cumulative_tokens", "cache_read_tokens", "cache_hit_pct",
                "input_tokens", "output_tokens", "state",
            ):
                if key in primary_entry:
                    context[key] = primary_entry[key]
        return context

    def practical_snapshot(
        self,
        tasks: list[dict[str, Any]],
        dispatches: list[dict[str, Any]],
        quotas: dict[str, Any],
        use_demo: bool,
        *,
        local_client: bool = False,
    ) -> dict[str, Any]:
        settings = load_settings(self.data_dir) if not use_demo else DEFAULT_SETTINGS
        context = (
            self.local_context(local_client=local_client)
            if not use_demo
            else {"available": False, "reason": "demo", "primary": None, "models": {}}
        )
        if use_demo:
            return {
                "is_demo": True,
                "settings": settings,
                "cost": {"reports": [], "by_task": {}, "projects": [], "by_executor": [], "filters": {}},
                "anomalies": [],
                "context": context,
                "source_note": "demo mode shows no task cost or alerts",
            }
        config = self.store.get_config()
        report = build_cost_report(tasks, self.data_dir, config)
        anomalies = derive_anomalies(
            tasks,
            quotas,
            settings,
            dispatches,
            data_dir=self.data_dir,
            reports=report["by_task"],
            context=context,
        )
        for anomaly in anomalies:
            task = report["by_task"].get(anomaly.get("task_id") or "")
            if task is not None:
                task["anomalies"].append(anomaly)
        return {
            "is_demo": False,
            "settings": settings,
            "cost": report,
            "anomalies": anomalies,
            "context": context,
            "automation": settings.get("automation"),
        }

    def remote_info(self) -> dict[str, Any]:
        lan_enabled = self.listen_host in ("0.0.0.0", "::", "")
        ips = discover_lan_ips()
        urls = [f"http://{ip}:{self.listen_port}" for ip in ips] if lan_enabled else []
        orbit_urls = list(urls)
        return {
            "lan_enabled": lan_enabled,
            "read_only_lan": self.read_only_lan,
            "host": self.listen_host,
            "port": self.listen_port,
            "local_url": f"http://127.0.0.1:{self.listen_port}",
            "lan_ips": ips,
            "urls": urls,
            "orbit_urls": orbit_urls,
        }

    def tokens(self, days: int = 7, force_demo: bool | None = None) -> dict[str, Any]:
        days = max(1, min(90, int(days)))
        use_demo = self.demo_mode if force_demo is None else force_demo
        if use_demo:
            return build_demo_tokens(days)
        return self.store.get_tokens(days)


def make_handler(app: TriBodyApp) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _is_loopback(self) -> bool:
            ip = (self.client_address[0] or "").strip()
            return ip in ("127.0.0.1", "::1", "::ffff:127.0.0.1")

        def _send_json(self, payload: Any, status: int = HTTPStatus.OK) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_file(self, path: Path) -> None:
            if not path.exists() or not path.is_file():
                self._send_json({"error": "not_found"}, HTTPStatus.NOT_FOUND)
                return
            mime, _ = mimetypes.guess_type(str(path))
            if path.suffix == ".svg":
                mime = "image/svg+xml"
            elif path.suffix == ".webmanifest":
                mime = "application/manifest+json; charset=utf-8"
            elif path.suffix == ".js":
                mime = "application/javascript; charset=utf-8"
            elif path.suffix == ".css":
                mime = "text/css; charset=utf-8"
            elif path.suffix == ".html":
                mime = "text/html; charset=utf-8"
            data = path.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", mime or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(data)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or 0)
            if length <= 0 or length > 1_048_576:
                return {}
            raw = self.rfile.read(length)
            try:
                parsed = json.loads(raw.decode("utf-8"))
                return parsed if isinstance(parsed, dict) else {}
            except ValueError:
                return {}

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)
            demo_q = qs.get("demo", [None])[0]
            lang_q = qs.get("lang", [None])[0]
            task_q = qs.get("task", [None])[0]
            force_demo = True if demo_q == "1" else (False if demo_q == "0" else None)

            if path == "/api/health":
                self._send_json({
                    "ok": True,
                    "demo_mode": app.demo_mode,
                    "read_only_client": app.read_only_lan and not self._is_loopback(),
                    "server_time": utc_now(),
                })
                return
            if path == "/api/state":
                snap = app.snapshot(
                    force_demo=force_demo,
                    lang=lang_q,
                    task_id=task_q,
                    local_client=self._is_loopback(),
                )
                snap["read_only_client"] = app.read_only_lan and not self._is_loopback()
                self._send_json(snap)
                return
            if path == "/api/orbit":
                self._send_json(app.snapshot(
                    force_demo=force_demo,
                    lang=lang_q,
                    task_id=task_q,
                    local_client=self._is_loopback(),
                )["orbit"])
                return
            if path == "/api/remote-info":
                self._send_json(app.remote_info())
                return
            if path == "/api/tokens":
                days = int(qs.get("days", ["7"])[0] or 7)
                self._send_json(app.tokens(days=days, force_demo=force_demo))
                return
            if path == "/api/config":
                self._send_json(load_config(app.data_dir))
                return
            if path == "/api/context":
                if not self._is_loopback():
                    self._send_json(
                        {"available": False, "error": "local_only"},
                        HTTPStatus.FORBIDDEN,
                    )
                    return
                self._send_json(app.local_context(local_client=True))
                return
            if path == "/api/supervision":
                if not self._is_loopback():
                    self._send_json({"ok": False, "error": "local_only"}, HTTPStatus.FORBIDDEN)
                    return
                if app.demo_mode:
                    self._send_json({"ok": False, "error": "demo_mode_read_only"}, HTTPStatus.CONFLICT)
                    return
                category = (qs.get("category", [None])[0] or "").strip() or None
                task_id = (qs.get("task", [None])[0] or "").strip() or None
                files_raw = qs.get("files", ["0"])[0]
                try:
                    files = max(0, min(10000, int(files_raw or 0)))
                except ValueError:
                    files = 0
                self._send_json(build_supervision(
                    app.store,
                    category=category,
                    task_id=task_id,
                    refresh=False,
                    query={
                        "title": (qs.get("title", [""])[0] or "")[:160],
                        "notes": (qs.get("notes", [""])[0] or "")[:400],
                        "files": files,
                        "track": (qs.get("track", [""])[0] or "")[:24],
                        "risk": (qs.get("risk", [""])[0] or "")[:16],
                    },
                ))
                return
            if path == "/icon-512.png":
                self._send_file(app.assets_dir / "tribody-icon.png")
                return

            if path in ("/orbit", "/embed/orbit"):
                # The standalone 3D HUD page was removed: the cockpit already
                # renders the orbit view inline. Keep old bookmarks working.
                self.send_response(HTTPStatus.FOUND)
                self.send_header("Location", "/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            routes = {
                "/": "index.html",
                "/index.html": "index.html",
                "/widget": "widget.html",
                "/manifest.webmanifest": "manifest.webmanifest",
                "/favicon.svg": "favicon.svg",
                "/favicon.ico": "favicon.svg",
            }
            if path in routes:
                self._send_file(app.web_dir / routes[path])
                return

            candidate = (app.web_dir / path.lstrip("/")).resolve()
            if candidate.is_relative_to(app.web_dir.resolve()) and candidate.is_file():
                if app.is_model_metrics_artifact(candidate) and not (
                    app.is_canonical_model_metrics(candidate)
                    and app.metrics_local_only()
                    and self._is_loopback()
                    and force_demo is not True
                ):
                    self._send_json({"error": "not_found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_file(candidate)
                return

            self._send_json({"error": "not_found", "path": path}, HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path

            # Optional read-only LAN supervision guard: remote devices (e.g., iPad) can monitor freely
            if app.read_only_lan and not self._is_loopback():
                self._send_json(
                    {"ok": False, "error": "read_only_lan_supervision"},
                    HTTPStatus.FORBIDDEN,
                )
                return

            body = self._read_json_body()
            # Synthetic demo telemetry is display-only.  The one exception is
            # the explicit toggle itself; recommendation is a pure read.
            if app.demo_mode and path not in ("/api/demo/toggle", "/api/recommend"):
                self._send_json({"ok": False, "error": "demo_mode_read_only"}, HTTPStatus.CONFLICT)
                return
            try:
                if path == "/api/demo/toggle":
                    app.demo_mode = bool(body.get("enabled", not app.demo_mode))
                    self._send_json({"ok": True, "demo_mode": app.demo_mode})
                    return
                if path == "/api/config":
                    save_config(app.data_dir, body)
                    self._send_json({"ok": True, "config": load_config(app.data_dir)})
                    return
                if path == "/api/quotas":
                    updated = app.store.set_quota(
                        role=str(body.get("role", "")),
                        remaining_pct=body.get("remaining_pct"),
                        burn_rate_pct_per_h=body.get("burn_rate_pct_per_h"),
                        window_label=str(body.get("window_label", "5h window")),
                        source=str(body.get("source", "api")),
                        eta_minutes=body.get("eta_minutes"),
                        resets_at=body.get("resets_at"),
                    )
                    self._send_json({"ok": True, "quota": updated})
                    return
                if path == "/api/tasks":
                    task = app.store.create_task(
                        title=str(body.get("title", "")),
                        owner=str(body.get("owner", "hub")),
                        project=str(body.get("project", "default")),
                        notes=str(body.get("notes", "")),
                        track=str(body.get("track", "track2")),
                        status=str(body.get("status", "in_progress")),
                        stage=body.get("stage"),
                        progress=body.get("progress"),
                        initiator=body.get("initiator"),
                        executor=body.get("executor"),
                        estimate_minutes=body.get("estimate_minutes"),
                        category=body.get("category"),
                        dispatch_decision=body.get("dispatch_decision") if isinstance(body.get("dispatch_decision"), dict) else None,
                    )
                    self._send_json({"ok": True, "task": TriBodyApp.public_task(task)}, HTTPStatus.CREATED)
                    return
                if path == "/api/tasks/update":
                    task = app.store.update_task(
                        str(body.get("task_id", "")),
                        status=body.get("status"),
                        owner=body.get("owner"),
                        stage=body.get("stage"),
                        progress=body.get("progress"),
                        notes=body.get("notes"),
                        rework_count=body.get("rework_count"),
                        receipt_verified=body.get("receipt_verified"),
                        category=body.get("category"),
                        report=body.get("report"),
                    )
                    self._send_json({"ok": True, "task": TriBodyApp.public_task(task)})
                    return
                if path == "/api/tasks/review":
                    task = app.store.record_supervisor_review(
                        str(body.get("task_id", "")),
                        evidence=str(body.get("evidence", "")),
                        reviewers=[str(item) for item in (body.get("reviewers") or []) if str(item).strip()] or None,
                    )
                    self._send_json({"ok": True, "task": TriBodyApp.public_task(task)})
                    return
                if path == "/api/decisions":
                    dec = app.store.create_decision(
                        question=str(body.get("question", "")),
                        options=list(body.get("options", [])),
                        task_id=body.get("task_id"),
                        recommended=body.get("recommended"),
                    )
                    self._send_json({"ok": True, "decision": dec}, HTTPStatus.CREATED)
                    return
                if path == "/api/decisions/resolve":
                    dec = app.store.resolve_decision(
                        str(body.get("decision_id", "")),
                        str(body.get("chosen", "")),
                    )
                    self._send_json({"ok": True, "decision": dec})
                    return
                if path == "/api/sessions":
                    sess = app.store.upsert_session(
                        session_id=str(body.get("session_id", "")),
                        role=str(body.get("role", "executor")),
                        label=str(body.get("label", "")),
                        status=str(body.get("status", "running")),
                        task_id=body.get("task_id"),
                    )
                    self._send_json({"ok": True, "session": sess})
                    return
                if path == "/api/dispatches":
                    initiator = body.get("initiator")
                    ev = app.store.record_dispatch(
                        source=str(body.get("source", "hub")),
                        target=str(body.get("target", "executor")),
                        summary=str(body.get("summary", "")),
                        kind=str(body.get("kind", "dispatch")),
                        status=str(body.get("status", "active")),
                        task_id=body.get("task_id"),
                        receipt_hash=body.get("receipt_hash"),
                        initiator=str(initiator) if initiator else None,
                    )
                    self._send_json({"ok": True, "event": ev}, HTTPStatus.CREATED)
                    return
                if path == "/api/gates/reserve":
                    res = reserve_advisor_gate(
                        app.store,
                        event_id=str(body.get("event_id", "")),
                        gate=str(body.get("gate", "")),
                        reason=str(body.get("reason", "")),
                        override=bool(body.get("override", False)),
                    )
                    status = HTTPStatus.OK if res.get("allowed") else HTTPStatus.CONFLICT
                    self._send_json(res, status)
                    return
                if path == "/api/tokens":
                    row = app.store.record_token_day(
                        date_str=str(body.get("date", "")),
                        hub=int(body.get("hub", 0)),
                        executor=int(body.get("executor", 0)),
                        advisor=int(body.get("advisor", 0)),
                    )
                    self._send_json({"ok": True, "row": row})
                    return
                if path == "/api/costs/record":
                    if app.demo_mode:
                        self._send_json({"ok": False, "error": "demo_mode_read_only"}, HTTPStatus.CONFLICT)
                        return
                    task_id = str(body.get("task_id", ""))
                    task = next((t for t in app.store.get_tasks() if t.get("task_id") == task_id), None)
                    if task is None:
                        raise KeyError("task not found")
                    values = body.get("values") if isinstance(body.get("values"), dict) else body
                    event = record_cost_event(
                        app.data_dir,
                        task_id=task_id,
                        project=str(task.get("project") or "default"),
                        role=str(body.get("role", "executor")),
                        phase=str(body.get("phase", "")),
                        kind="usage",
                        values=values,
                        source=str(body.get("source", "api")),
                        quality="measured",
                        session_id=str(body.get("session_id", "")),
                        run_id=str(body.get("run_id", "")),
                        round_no=int(body.get("round", 0) or 0),
                        note=str(body.get("note", "")),
                    )
                    self._send_json({"ok": True, "event": event})
                    return
                if path == "/api/settings":
                    if app.demo_mode:
                        self._send_json({"ok": False, "error": "demo_mode_read_only"}, HTTPStatus.CONFLICT)
                        return
                    self._send_json({"ok": True, "settings": save_settings(app.data_dir, body)})
                    return
                if path == "/api/anomalies/ack":
                    if app.demo_mode:
                        self._send_json({"ok": False, "error": "demo_mode_read_only"}, HTTPStatus.CONFLICT)
                        return
                    self._send_json({
                        "ok": True,
                        "state": acknowledge_anomaly(
                            app.data_dir,
                            str(body.get("anomaly_id", "")),
                            str(body.get("action", "ack")),
                            int(body.get("minutes", 30) or 30),
                        ),
                    })
                    return
                if path == "/api/recommend":
                    report = build_cost_report(
                        app.store.get_tasks(), app.data_dir, app.store.get_config()
                    )
                    self._send_json(recommend_dispatch(
                        body,
                        app.store.get_quotas(),
                        load_settings(app.data_dir) if not app.demo_mode else DEFAULT_SETTINGS,
                        report.get("reports") or [],
                    ))
                    return
                if path == "/api/automation/run":
                    if app.demo_mode:
                        self._send_json({"ok": False, "error": "demo_mode_read_only"}, HTTPStatus.CONFLICT)
                        return
                    task_id = str(body.get("task_id", "")).strip() or None
                    self._send_json(run_auto_verification(app.store, task_id=task_id))
                    return
            except (ValueError, KeyError) as exc:
                self._send_json({"ok": False, "error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return

            self._send_json({"error": "not_found", "path": path}, HTTPStatus.NOT_FOUND)

    return Handler


def dashboard_url(host: str, port: int) -> str:
    """Browser URL for a server bound to `host` (wildcard binds resolve to loopback)."""
    browser_host = host if host not in ("", "0.0.0.0", "::") else "127.0.0.1"
    return f"http://{browser_host}:{port}/"


def open_dashboard(host: str, port: int) -> bool:
    """Ask the default browser to open the dashboard; never raises."""
    try:
        return bool(webbrowser.open(dashboard_url(host, port)))
    except Exception:
        return False


def tri_body_already_running(host: str, port: int, timeout: float = 0.8) -> bool:
    """True when a TriBody server already answers on this port.

    Binding alone is not a reliable guard on Windows: SO_REUSEADDR lets a
    second process share the port, so probe the health endpoint instead.
    """
    try:
        with urllib.request.urlopen(dashboard_url(host, port) + "api/health", timeout=timeout) as response:
            payload = json.loads(response.read(4096).decode("utf-8", "replace"))
        return bool(payload.get("ok"))
    except Exception:
        return False


def _start_quota_sync(app: TriBodyApp) -> None:
    """Refresh quotas in the background: real provider if configured, else decay.

    Runs once at startup and then every `quota_sync.interval_hours` (default 6h).
    Between runs the percentage decays by the recorded burn rate and is labelled
    `estimated`, so the UI never presents a guess as a measurement.
    """
    from .quota_sync import settings_of, sync_once

    def loop() -> None:
        while True:
            interval = 6.0
            try:
                config = app.store.get_config()
                settings = settings_of(config)
                interval = float(settings.get("interval_hours") or 6.0)
                sync_once(app.store, config)
            except Exception:  # never let the scheduler die
                pass
            time.sleep(max(300.0, interval * 3600.0))

    try:
        if not settings_of(app.store.get_config()).get("enabled", True):
            return
    except Exception:
        return
    threading.Thread(target=loop, name="tribody-quota-sync", daemon=True).start()
    try:
        interval = float(settings_of(app.store.get_config()).get("interval_hours") or 6.0)
        print(f"  Quota sync   : every {interval:g}h (measured where possible, estimated in between)", flush=True)
    except Exception:
        pass


def run_server(
    host: str = "127.0.0.1",
    port: int = 8765,
    data_dir: Path | None = None,
    demo_mode: bool = False,
    read_only_lan: bool = False,
    open_browser: bool = False,
) -> None:
    _configure_console_utf8()
    if open_browser and tri_body_already_running(host, port):
        print(f"TriBody Cockpit is already running on port {port}; opening it.")
        open_dashboard(host, port)
        return
    resolved = resolve_data_dir(data_dir)
    app = TriBodyApp(
        resolved,
        demo_mode=demo_mode,
        listen_host=host,
        listen_port=port,
        read_only_lan=read_only_lan,
    )
    try:
        server = ThreadingHTTPServer((host, port), make_handler(app))
    except OSError as exc:
        # The port is already taken: if this launch was only meant to show the
        # dashboard, hand the existing instance to the browser instead of
        # failing (double-clicking the shortcut twice must be harmless).
        if open_browser and getattr(exc, "errno", None) in (
            errno.EADDRINUSE, 10048,  # 10048 = WSAEADDRINUSE on Windows
        ):
            print(f"TriBody Cockpit is already running on port {port}; opening it.")
            open_dashboard(host, port)
            return
        raise
    metrics = ModelMetricsSupervisor(
        repo_dir=repo_root(),
        data_dir=resolved,
        web_dir=app.web_dir,
        demo_mode=demo_mode,
        listen_host=host,
        listen_port=port,
    )
    try:
        try:
            metrics_state = metrics.start_if_needed()
        except Exception:
            # Live usage is optional; never block the cockpit because of it.
            metrics_state = "unavailable"
        mode_tag = "DEMO" if demo_mode else "LIVE"
        lan_note = " · LAN READ-ONLY" if (host in ("0.0.0.0", "::") and read_only_lan) else (" · LAN" if host in ("0.0.0.0", "::") else "")
        print(f"TriBody Cockpit [{mode_tag}{lan_note}] listening on http://{host}:{port}")
        print(f"  Full Cockpit : http://127.0.0.1:{port}/")
        print(f"  Mini Widget  : http://127.0.0.1:{port}/widget")
        if metrics_state == "started":
            print("  Model metrics: live collector started for this session")
        if host in ("0.0.0.0", "::"):
            for ip in discover_lan_ips():
                print(f"  iPad / LAN   : http://{ip}:{port}/")
        print(f"  Workspace    : {resolved}")
        if open_browser:
            # The socket is already listening, so the browser can load the page
            # right away; no polling loop is needed.
            if not open_dashboard(host, port):
                print("  Could not open a browser; open the URL above manually.")
        try:
            _start_quota_sync(app)
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nShutting down TriBody Cockpit.")
    finally:
        metrics.stop()
        server.server_close()
