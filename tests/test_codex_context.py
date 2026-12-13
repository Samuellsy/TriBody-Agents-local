"""Synthetic tests for the read-only Codex numeric context supplement.

Every test uses a throw-away home directory under the checkout.  No real Codex
rollout, transcript or configuration is read.
"""

from __future__ import annotations

import contextlib
import datetime as dt
import json
import shutil
import threading
import unittest
import urllib.request
import uuid
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

from tribody import server as server_mod
from tribody.codex_context import (
    CodexContextCache,
    collect_codex_context,
    parse_token_count_event,
)
from tribody.server import TriBodyApp, make_handler
from tribody.executor import _codex_session_snapshot
from tribody.store import TriBodyStore

BASE = Path(__file__).resolve().parent.parent / ".tmp-tests"


@contextlib.contextmanager
def temporary_repo():
    BASE.mkdir(parents=True, exist_ok=True)
    root = BASE / f"codex-context-{uuid.uuid4().hex[:10]}"
    root.mkdir()
    try:
        (root / "data").mkdir()
        (root / "web").mkdir()
        (root / "data" / "dsh-headless.local.yml").write_text("[]\n", encoding="utf-8")
        (root / "web" / "model-metrics.json").write_text(
            json.dumps(
                {
                    "schema_version": 1,
                    "generated_at": dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z"),
                    "stale_after_sec": 20,
                    "models": {
                        "v4": {
                            "id": "v4",
                            "source": "dsh",
                            "status": "ok",
                            "updated_at": dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z"),
                            "stale_after_sec": 300,
                            "windows": [],
                            "activity": {
                                "context_tokens": 300,
                                "context_window": 6000,
                                "context_estimated": True,
                                "tokens": 900,
                                "cache_read_tokens": 100,
                                "cache_hit_pct": 20,
                            },
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        with patch.object(server_mod, "repo_root", return_value=root):
            yield root
    finally:
        shutil.rmtree(root, ignore_errors=True)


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


def _write_rollout(home: Path, rows: list[dict]) -> Path:
    now = dt.datetime.now(dt.timezone.utc)
    day = home / ".codex" / "sessions" / f"{now.year:04d}" / f"{now.month:02d}" / f"{now.day:02d}"
    day.mkdir(parents=True)
    file = day / "rollout-synthetic.jsonl"
    file.write_text("\n".join(json.dumps(row) for row in rows), encoding="utf-8")
    return file


def _token_event(**overrides) -> dict:
    payload = {
        "type": "token_count",
        "info": {
            "model_context_window": 8000,
            "last_token_usage": {
                "total_tokens": 600, "input_tokens": 500,
                "cached_input_tokens": 300, "output_tokens": 100,
            },
            "total_token_usage": {
                "total_tokens": 1500, "input_tokens": 1000,
                "cached_input_tokens": 400, "output_tokens": 100,
            },
        },
        "content": "PRIVATE-CONTENT",
    }
    payload.update(overrides)
    return {
        "timestamp": "2099-01-02T03:04:05.000Z",
        "type": "event_msg",
        "payload": payload,
        "message": "PRIVATE-MESSAGE",
    }


class CodexParserTests(unittest.TestCase):
    def test_parses_only_numeric_fields_and_marks_context_estimated(self) -> None:
        parsed = parse_token_count_event(_token_event())
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["context_tokens"], 600)
        self.assertEqual(parsed["context_window"], 8000)
        self.assertEqual(parsed["context_pct"], 7.5)
        self.assertTrue(parsed["context_estimated"])
        self.assertEqual(parsed["session_cumulative_tokens"], 1500)
        self.assertEqual(parsed["cache_read_tokens"], 400)
        self.assertEqual(parsed["cache_hit_pct"], 40)
        self.assertEqual(parsed["state"], "unknown")
        self.assertNotIn("PRIVATE", json.dumps(parsed))

    def test_rejects_other_event_types_and_missing_timestamp(self) -> None:
        wrong = _token_event()
        wrong["type"] = "agent_message"
        self.assertIsNone(parse_token_count_event(wrong))
        no_stamp = _token_event()
        no_stamp.pop("timestamp")
        self.assertIsNone(parse_token_count_event(no_stamp))


class CodexCollectionTests(unittest.TestCase):
    def test_collect_uses_latest_event_and_never_returns_raw_content_or_paths(self) -> None:
        with temporary_repo() as root:
            home = root / "home"
            _write_rollout(home, [
                _token_event(),
                {
                    **_token_event(),
                    "timestamp": "2099-01-02T04:05:06.000Z",
                    "payload": {
                        **_token_event()["payload"],
                        "info": {
                            "model_context_window": 10000,
                            "last_token_usage": {"total_tokens": 900},
                            "total_token_usage": {
                                "total_tokens": 1900, "input_tokens": 1200,
                                "cached_input_tokens": 600, "output_tokens": 100,
                            },
                        },
                    },
                },
            ])
            context = collect_codex_context(home)
            self.assertTrue(context["available"])
            self.assertEqual(context["context_tokens"], 900)
            self.assertEqual(context["context_window"], 10000)
            self.assertEqual(context["context_pct"], 9.0)
            self.assertEqual(context["session_cumulative_tokens"], 1900)
            self.assertEqual(context["cache_hit_pct"], 50)
            serialized = json.dumps(context)
            self.assertNotIn("PRIVATE", serialized)
            self.assertNotIn(str(home), serialized)
            self.assertNotIn("rollout", serialized)

    def test_missing_token_count_is_unknown_not_fabricated(self) -> None:
        with temporary_repo() as root:
            home = root / "home"
            context = collect_codex_context(home)
            self.assertFalse(context["available"])
            self.assertEqual(context["reason"], "no_token_count")
            self.assertNotIn("context_tokens", context)

    def test_cache_returns_cached_value_without_blocking(self) -> None:
        calls = []

        def fake_collect(home):
            calls.append(home)
            return {
                "available": True,
                "context_tokens": 1,
                "context_window": 2,
            }

        cache = CodexContextCache(home=Path("synthetic-home"), ttl_seconds=15)
        with patch("tribody.codex_context.collect_codex_context", side_effect=fake_collect):
            self.assertFalse(cache.get()["available"])  # warming, never blocks
            cache.refresh_now()
            value = cache.get()
        self.assertTrue(value["available"])
        self.assertEqual(value["context_tokens"], 1)


class ContextApiGatingTests(unittest.TestCase):
    def _app(self, root: Path, home: Path) -> TriBodyApp:
        app = TriBodyApp(
            root / "data",
            demo_mode=False,
            listen_host="127.0.0.1",
            listen_port=8765,
            codex_home=home,
        )
        app.codex_context.refresh_now()
        return app

    def test_local_state_exposes_astra_and_keeps_v4_when_present(self) -> None:
        with temporary_repo() as root:
            home = root / "home"
            _write_rollout(home, [_token_event()])
            app = self._app(root, home)
            with serve(app) as base:
                with urllib.request.urlopen(f"{base}/api/state", timeout=5) as response:
                    body = response.read().decode("utf-8")
            payload = json.loads(body)
            context = payload["practical"]["context"]
            self.assertTrue(context["available"])
            self.assertEqual(context["primary"], "astra")
            self.assertEqual(context["models"]["astra"]["context_pct"], 7.5)
            self.assertEqual(context["models"]["v4"]["context_pct"], 5.0)
            self.assertNotIn("PRIVATE", body)
            self.assertNotIn(str(home), body)
            self.assertNotIn("rollout", body)

    def test_direct_snapshot_defaults_to_fail_closed(self) -> None:
        with temporary_repo() as root:
            home = root / "home"
            _write_rollout(home, [_token_event()])
            app = self._app(root, home)
            context = app.local_context()
            self.assertFalse(context["available"])
            self.assertEqual(context["reason"], "non_loopback_client")
            self.assertEqual(context["models"], {})

    def test_lan_client_gets_no_astra_numbers(self) -> None:
        with temporary_repo() as root:
            home = root / "home"
            _write_rollout(home, [_token_event()])
            app = self._app(root, home)
            handler = object.__new__(make_handler(app))
            handler.client_address = ("192.168.1.50", 54321)
            handler.path = "/api/state"
            handler._send_json = Mock()
            handler._send_file = Mock()
            handler.do_GET()
            payload = handler._send_json.call_args.args[0]
            context = payload["practical"]["context"]
            self.assertFalse(context["available"])
            self.assertEqual(context["reason"], "non_loopback_client")
            self.assertEqual(context["models"], {})
            self.assertNotIn("7.5", json.dumps(context))

    def test_lan_context_endpoint_is_denied(self) -> None:
        with temporary_repo() as root:
            home = root / "home"
            _write_rollout(home, [_token_event()])
            app = self._app(root, home)
            handler = object.__new__(make_handler(app))
            handler.client_address = ("192.168.1.50", 54321)
            handler.path = "/api/context"
            handler._send_json = Mock()
            handler.do_GET()
            self.assertEqual(handler._send_json.call_args.args[1], 403)
            self.assertFalse(handler._send_json.call_args.args[0]["available"])

    def test_demo_and_custom_data_are_denied(self) -> None:
        with temporary_repo() as root:
            home = root / "home"
            _write_rollout(home, [_token_event()])
            demo = TriBodyApp(
                root / "data", demo_mode=True, listen_host="127.0.0.1",
                listen_port=8765, codex_home=home,
            )
            self.assertFalse(demo.local_context(local_client=True)["available"])
            custom = TriBodyApp(
                root / "custom-data", demo_mode=False, listen_host="127.0.0.1",
                listen_port=8765, codex_home=home,
            )
            self.assertEqual(
                custom.local_context(local_client=True)["reason"],
                "local_only_guard",
            )

    def test_task_snapshot_reads_only_real_default_data_dir(self) -> None:
        with temporary_repo() as root:
            with patch("tribody.executor.collect_codex_context") as collector:
                custom_store = TriBodyStore(root / "custom")
                self.assertIsNone(_codex_session_snapshot(custom_store))
                collector.assert_not_called()
            with patch("tribody.executor.repo_root", return_value=root):
                with patch(
                    "tribody.executor.collect_codex_context",
                    return_value={
                        "available": True,
                        "context_tokens": 600,
                        "context_window": 8000,
                        "session_cumulative_tokens": 1500,
                        "input_tokens": 1000,
                        "cache_read_tokens": 400,
                        "output_tokens": 100,
                        "cache_hit_pct": 40,
                    },
                ):
                    default_store = TriBodyStore(root / "data")
                    values = _codex_session_snapshot(default_store)
                    self.assertEqual(values["session_cumulative_tokens"], 1500)
                    self.assertEqual(values["cache_hit_pct"], 40)


if __name__ == "__main__":
    unittest.main()
