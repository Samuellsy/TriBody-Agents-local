"""Backend tests for the optional local model-metrics lifecycle and gating.

All tests use temporary repositories/data directories and mock process
creation. No collector is started and no real user directory is read.
"""

from __future__ import annotations

import contextlib
import datetime as dt
import io
import json
import os
import shutil
import subprocess
import threading
import unittest
import urllib.error
import urllib.request
import uuid
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

from tribody import server as server_mod
from tribody.server import (
    METRICS_FRESH_SECONDS,
    ModelMetricsSupervisor,
    TriBodyApp,
    find_compatible_node,
    make_handler,
    metrics_local_context_allowed,
    metrics_snapshot_is_fresh,
    node_major_version,
)


_TEST_TMP_ROOT = Path(__file__).resolve().parent / "_tmp_server_metrics"


@contextlib.contextmanager
def _temporary_directory():
    """Keep scratch files inside the checkout so confined test runs can write.

    ``tempfile`` creates owner-only DACLs on Windows, which some confined test
    runners cannot write through; a plain mkdir inherits the checkout ACL.
    """
    _TEST_TMP_ROOT.mkdir(parents=True, exist_ok=True)
    path = _TEST_TMP_ROOT / f"metrics-{uuid.uuid4().hex}"
    path.mkdir()
    try:
        yield str(path)
    finally:
        shutil.rmtree(path, ignore_errors=True)


def _iso(now: dt.datetime | None = None) -> str:
    stamp = now or dt.datetime.now(dt.timezone.utc)
    return stamp.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def _write_snapshot(path: Path, generated_at: str | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "generated_at": generated_at or _iso(),
                "stale_after_sec": 20,
                "models": {},
            }
        ),
        encoding="utf-8",
    )


@contextlib.contextmanager
def temporary_repo():
    """A throwaway checkout whose repo_root() is patched for the block."""
    with _temporary_directory() as tmp:
        root = Path(tmp).resolve()
        (root / "data").mkdir()
        (root / "web").mkdir()
        (root / "scripts").mkdir()
        (root / "data" / "dsh-headless.local.yml").write_text("[]\n", encoding="utf-8")
        (root / "scripts" / "model_metrics.cjs").write_text("// mocked collector\n", encoding="utf-8")
        (root / "web" / "app.js").write_text("console.log('ok')\n", encoding="utf-8")
        with patch.object(server_mod, "repo_root", return_value=root):
            yield root


@contextlib.contextmanager
def serve(app: TriBodyApp):
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(app))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def fetch(url: str) -> tuple[int, str]:
    try:
        with urllib.request.urlopen(url, timeout=5) as response:
            return response.status, response.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8")


class MetricsContextTests(unittest.TestCase):
    def test_context_requires_default_data_overlay_loopback_and_port(self) -> None:
        with temporary_repo() as root:
            data = root / "data"
            self.assertTrue(metrics_local_context_allowed(data, False, "127.0.0.1", 8765))
            self.assertFalse(metrics_local_context_allowed(data, True, "127.0.0.1", 8765))
            self.assertFalse(metrics_local_context_allowed(data, False, "0.0.0.0", 8765))
            self.assertFalse(metrics_local_context_allowed(data, False, "localhost", 8765))
            self.assertFalse(metrics_local_context_allowed(data, False, "127.0.0.1", 8766))
            custom = root / "custom-data"
            custom.mkdir()
            (custom / "dsh-headless.local.yml").write_text("[]\n", encoding="utf-8")
            self.assertFalse(metrics_local_context_allowed(custom, False, "127.0.0.1", 8765))
            (data / "dsh-headless.local.yml").unlink()
            self.assertFalse(metrics_local_context_allowed(data, False, "127.0.0.1", 8765))

    def test_freshness_uses_generated_at_not_just_existence(self) -> None:
        with _temporary_directory() as tmp:
            root = Path(tmp)
            now = dt.datetime(2026, 12, 13, 12, 0, 0, tzinfo=dt.timezone.utc)
            fresh = root / "fresh.json"
            _write_snapshot(fresh, _iso(now - dt.timedelta(seconds=10)))
            self.assertTrue(metrics_snapshot_is_fresh(fresh, now=now))
            stale = root / "stale.json"
            _write_snapshot(stale, _iso(now - dt.timedelta(seconds=METRICS_FRESH_SECONDS + 5)))
            self.assertFalse(metrics_snapshot_is_fresh(stale, now=now))
            bad = root / "bad.json"
            bad.write_text("{not json", encoding="utf-8")
            self.assertFalse(metrics_snapshot_is_fresh(bad, now=now))
            self.assertFalse(metrics_snapshot_is_fresh(root / "missing.json", now=now))
            no_stamp = root / "no-stamp.json"
            no_stamp.write_text(json.dumps({"schema_version": 1}), encoding="utf-8")
            self.assertFalse(metrics_snapshot_is_fresh(no_stamp, now=now))

    def test_node_major_version_parsing(self) -> None:
        completed = subprocess.CompletedProcess([], 0, stdout=b"v24.24.0\r\n", stderr=b"")
        with patch.object(server_mod.subprocess, "run", return_value=completed) as run:
            self.assertEqual(node_major_version("node"), 24)
        kwargs = run.call_args.kwargs
        self.assertNotIn("windowsHide", kwargs)
        if os.name == "nt":
            self.assertTrue(kwargs["creationflags"] & subprocess.CREATE_NO_WINDOW)
        completed = subprocess.CompletedProcess([], 0, stdout=b"v23.9.1\n", stderr=b"")
        with patch.object(server_mod.subprocess, "run", return_value=completed):
            self.assertEqual(node_major_version("node"), 23)
        completed = subprocess.CompletedProcess([], 0, stdout=b"not a version\n", stderr=b"")
        with patch.object(server_mod.subprocess, "run", return_value=completed):
            self.assertIsNone(node_major_version("node"))
        with patch.object(server_mod.subprocess, "run", side_effect=OSError("missing")):
            self.assertIsNone(node_major_version("node"))

    def test_find_compatible_node_requires_major_24(self) -> None:
        fake_path = r"C:\fake\node.exe"
        with patch.object(server_mod.shutil, "which", side_effect=lambda name: fake_path if name == "node" else None):
            with patch.object(server_mod, "node_major_version", return_value=24):
                self.assertEqual(find_compatible_node(), fake_path)
            with patch.object(server_mod, "node_major_version", return_value=23):
                self.assertIsNone(find_compatible_node())
        with patch.object(server_mod.shutil, "which", return_value=None):
            self.assertIsNone(find_compatible_node())


class ModelMetricsSupervisorTests(unittest.TestCase):
    def _supervisor(self, root: Path, **overrides) -> ModelMetricsSupervisor:
        options = {
            "repo_dir": root,
            "data_dir": root / "data",
            "web_dir": root / "web",
            "demo_mode": False,
            "listen_host": "127.0.0.1",
            "listen_port": 8765,
        }
        options.update(overrides)
        return ModelMetricsSupervisor(**options)

    def test_fresh_snapshot_skips_spawn(self) -> None:
        with temporary_repo() as root:
            _write_snapshot(root / "web" / "model-metrics.json")
            supervisor = self._supervisor(root)
            with patch.object(server_mod, "find_compatible_node", return_value="node") as finder, patch.object(
                server_mod.subprocess, "Popen"
            ) as popen:
                self.assertEqual(supervisor.start_if_needed(), "fresh")
            finder.assert_not_called()
            popen.assert_not_called()

    def test_disallowed_context_never_spawns(self) -> None:
        with temporary_repo() as root:
            supervisor = self._supervisor(root, demo_mode=True)
            with patch.object(server_mod.subprocess, "Popen") as popen:
                self.assertEqual(supervisor.start_if_needed(), "disabled")
            popen.assert_not_called()

    def test_spawns_hidden_node24_collector(self) -> None:
        with temporary_repo() as root:
            supervisor = self._supervisor(root)
            process = Mock()
            process.poll.return_value = None
            with patch.object(server_mod, "find_compatible_node", return_value="node24"), patch.object(
                server_mod.subprocess, "Popen", return_value=process
            ) as popen:
                self.assertEqual(supervisor.start_if_needed(), "started")
                self.assertTrue(supervisor.running)
            args, kwargs = popen.call_args
            argv = args[0]
            self.assertEqual(argv[0], "node24")
            self.assertEqual(argv[1], str(root / "scripts" / "model_metrics.cjs"))
            self.assertIn(f"--project={root}", argv)
            self.assertIn(f"--out={root / 'web' / 'model-metrics.json'}", argv)
            self.assertIn("--server=http://127.0.0.1:8765", argv)
            self.assertEqual(kwargs["cwd"], str(root))
            self.assertIs(kwargs["stdin"], subprocess.DEVNULL)
            self.assertIs(kwargs["stdout"], subprocess.DEVNULL)
            self.assertIs(kwargs["stderr"], subprocess.DEVNULL)
            self.assertNotIn("windowsHide", kwargs)
            if os.name == "nt":
                self.assertTrue(kwargs["creationflags"] & subprocess.CREATE_NO_WINDOW)
            supervisor.stop()

    def test_missing_node_missing_script_and_spawn_failure_degrade(self) -> None:
        with temporary_repo() as root:
            supervisor = self._supervisor(root)
            with patch.object(server_mod, "find_compatible_node", return_value=None), patch.object(
                server_mod.subprocess, "Popen"
            ) as popen:
                self.assertEqual(supervisor.start_if_needed(), "node_unavailable")
            popen.assert_not_called()

            (root / "scripts" / "model_metrics.cjs").unlink()
            with patch.object(server_mod, "find_compatible_node", return_value="node24"), patch.object(
                server_mod.subprocess, "Popen"
            ) as popen:
                self.assertEqual(supervisor.start_if_needed(), "collector_missing")
            popen.assert_not_called()

            (root / "scripts" / "model_metrics.cjs").write_text("// restored\n", encoding="utf-8")
            with patch.object(server_mod, "find_compatible_node", return_value="node24"), patch.object(
                server_mod.subprocess, "Popen", side_effect=OSError("cannot spawn")
            ):
                self.assertEqual(supervisor.start_if_needed(), "spawn_failed")
                self.assertFalse(supervisor.running)

    def test_stop_terminates_then_kills_and_is_idempotent(self) -> None:
        with temporary_repo() as root:
            supervisor = self._supervisor(root)
            process = Mock()
            process.poll.return_value = None
            process.wait.side_effect = [subprocess.TimeoutExpired(["node"], 5), None]
            supervisor._process = process
            supervisor.stop()
            process.terminate.assert_called_once_with()
            process.kill.assert_called_once_with()
            self.assertEqual(process.wait.call_count, 2)
            self.assertIsNone(supervisor._process)
            supervisor.stop()
            process.terminate.assert_called_once_with()


class ServerLifecycleTests(unittest.TestCase):
    def _run_server_with(self, metrics: Mock, server: Mock) -> None:
        with temporary_repo() as root, patch.object(
            server_mod, "ThreadingHTTPServer", return_value=server
        ), patch.object(server_mod, "make_handler", return_value=object), patch.object(
            server_mod, "ModelMetricsSupervisor", return_value=metrics
        ), patch.object(server_mod, "resolve_data_dir", return_value=root / "data"):
            with contextlib.redirect_stdout(io.StringIO()):
                server_mod.run_server(host="127.0.0.1", port=8765)

    def test_collector_is_stopped_when_serving_ends(self) -> None:
        server = Mock()
        server.serve_forever.side_effect = KeyboardInterrupt
        metrics = Mock()
        metrics.start_if_needed.return_value = "started"
        self._run_server_with(metrics, server)
        metrics.start_if_needed.assert_called_once_with()
        metrics.stop.assert_called_once_with()
        server.server_close.assert_called_once_with()

    def test_start_failure_does_not_block_the_cockpit(self) -> None:
        server = Mock()
        server.serve_forever.side_effect = KeyboardInterrupt
        metrics = Mock()
        metrics.start_if_needed.side_effect = RuntimeError("node unavailable")
        self._run_server_with(metrics, server)
        server.serve_forever.assert_called_once_with()
        metrics.stop.assert_called_once_with()
        server.server_close.assert_called_once_with()


class StaticMetricsTests(unittest.TestCase):
    def _app(self, root: Path, data_dir: Path | None = None, **overrides) -> TriBodyApp:
        options = {
            "demo_mode": False,
            "listen_host": "127.0.0.1",
            "listen_port": 8765,
        }
        options.update(overrides)
        return TriBodyApp(data_dir or (root / "data"), **options)

    def test_allowed_context_serves_only_the_canonical_snapshot(self) -> None:
        with temporary_repo() as root:
            metrics = root / "web" / "model-metrics.json"
            _write_snapshot(metrics, _iso())
            sentinel = metrics.read_text(encoding="utf-8")
            (root / "web" / ".model-metrics.json.123.456.tmp").write_text(sentinel, encoding="utf-8")
            nested = root / "web" / "nested"
            nested.mkdir()
            (nested / "model-metrics.json").write_text(sentinel, encoding="utf-8")
            alias = root / "web" / "usage-alias.json"
            try:
                os.link(metrics, alias)
                alias_ready = True
            except OSError:
                alias_ready = False

            app = self._app(root)
            with serve(app) as base:
                status, body = fetch(f"{base}/model-metrics.json")
                self.assertEqual(status, 200)
                self.assertEqual(body, sentinel)
                status, body = fetch(f"{base}/model-metrics.json?t=1")
                self.assertEqual(status, 200)
                status, _ = fetch(f"{base}/model-metrics.json?demo=1")
                self.assertEqual(status, 404)
                status, _ = fetch(f"{base}/.model-metrics.json.123.456.tmp")
                self.assertEqual(status, 404)
                status, _ = fetch(f"{base}/nested/model-metrics.json")
                self.assertEqual(status, 404)
                status, _ = fetch(f"{base}/app.js")
                self.assertEqual(status, 200)
                if alias_ready:
                    status, _ = fetch(f"{base}/usage-alias.json")
                    self.assertEqual(status, 404)

    def test_demo_lan_custom_data_wrong_port_and_missing_overlay_are_denied(self) -> None:
        with temporary_repo() as root:
            metrics = root / "web" / "model-metrics.json"
            _write_snapshot(metrics, _iso())
            custom = root / "custom-data"
            custom.mkdir()
            (custom / "dsh-headless.local.yml").write_text("[]\n", encoding="utf-8")
            cases = [
                ("demo", self._app(root, demo_mode=True)),
                ("lan", self._app(root, listen_host="0.0.0.0")),
                ("custom-data", self._app(root, data_dir=custom)),
                ("wrong-port", self._app(root, listen_port=8766)),
            ]
            for label, app in cases:
                with self.subTest(case=label), serve(app) as base:
                    status, body = fetch(f"{base}/model-metrics.json")
                    self.assertEqual(status, 404)
                    self.assertNotIn("schema_version", body)

            (root / "data" / "dsh-headless.local.yml").unlink()
            with serve(self._app(root)) as base:
                status, _ = fetch(f"{base}/model-metrics.json")
                self.assertEqual(status, 404)

    def test_non_loopback_client_cannot_read_snapshot(self) -> None:
        with temporary_repo() as root:
            _write_snapshot(root / "web" / "model-metrics.json", _iso())
            app = self._app(root)
            handler = object.__new__(make_handler(app))
            handler.client_address = ("192.168.1.50", 54321)
            handler.path = "/model-metrics.json"
            handler._send_file = Mock()
            handler._send_json = Mock()
            handler.do_GET()
            handler._send_file.assert_not_called()
            self.assertEqual(handler._send_json.call_args.args[1], 404)

            handler.client_address = ("127.0.0.1", 54321)
            handler._send_file.reset_mock()
            handler._send_json.reset_mock()
            handler.do_GET()
            handler._send_json.assert_not_called()
            handler._send_file.assert_called_once_with((app.web_dir / "model-metrics.json").resolve())

    def test_benign_static_paths_are_unaffected(self) -> None:
        with temporary_repo() as root:
            _write_snapshot(root / "web" / "model-metrics.json", _iso())
            app = self._app(root)
            (root / "web" / "plain.txt").write_text("plain", encoding="utf-8")
            with serve(app) as base:
                status, body = fetch(f"{base}/plain.txt")
                self.assertEqual(status, 200)
                self.assertEqual(body, "plain")


if __name__ == "__main__":
    unittest.main()
