"""Supervision tests: acceptance, exact usage binding, history and repair limits.

All files are throw-away copies under ``.tmp-tests``.  No real DSH/Codex
session, business task or configuration file is modified.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import threading
import unittest
import uuid
import datetime as dt
import urllib.request
import urllib.error
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from tribody.acceptance import resolve_verification_plan, run_acceptance
from tribody.config import save_config
from tribody.executor import dispatch_to_executor
from tribody.practical import run_auto_verification, save_settings
from tribody.repair import decide_repair
from tribody.store import TriBodyStore
from tribody.server import TriBodyApp, make_handler
from tribody.supervision import (
    _mode,
    _mode_metrics,
    _recommendation,
    build_supervision,
)
from tribody.usage import (
    _backfill_task,
    _run_windows,
    bind_run_session,
    codex_turn_usage,
    detect_run_session,
    encode_workspace,
    load_bindings,
    refresh_usage,
    save_bindings,
    snapshot_sessions,
    task_usage,
)

BASE = Path(__file__).resolve().parent.parent / ".tmp-tests"


class SupervisionTestBase(unittest.TestCase):
    def setUp(self) -> None:
        BASE.mkdir(parents=True, exist_ok=True)
        self.data_dir = BASE / f"supervision-{uuid.uuid4().hex[:10]}"
        self.data_dir.mkdir(parents=True, exist_ok=False)
        self.store = TriBodyStore(self.data_dir)
        self.workspace = self.data_dir / "ws"
        self.workspace.mkdir()

    def tearDown(self) -> None:
        shutil.rmtree(self.data_dir, ignore_errors=True)

    def write_supervision(self, payload: dict) -> None:
        (self.data_dir / "supervision.json").write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    def make_test_file(self, workspace: Path, name: str = "test_ok.py") -> None:
        (workspace / name).write_text(
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_ok(self):\n"
            "        self.assertTrue(True)\n",
            encoding="utf-8",
        )


class AcceptanceTests(SupervisionTestBase):
    def test_configured_check_passes_and_saves_sanitized_evidence(self) -> None:
        self.make_test_file(self.workspace)
        self.write_supervision({
            "verification": {
                "allowed_workspace_roots": [str(self.data_dir)],
                "allowed_executables": ["python.exe", "python", "python3", "node"],
                "task_types": {
                    "backend": {"commands": [[sys.executable, "-m", "unittest", "discover", "-s", "."]]},
                },
            }
        })
        task = self.store.create_task(
            "backend acceptance", owner="executor", category="backend",
            workspace=str(self.workspace),
        )
        out = run_acceptance(self.store, task_id=task["task_id"], task_type="backend")
        self.assertEqual(out["status"], "passed")
        self.assertTrue(out["ran"])
        self.assertTrue(out["not_supervisor_review"])
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(current["status"], "done")
        evidence = current["acceptance"]["evidence"]
        self.assertTrue(evidence["not_supervisor_review"])
        self.assertNotIn(str(self.workspace), json.dumps(current["acceptance"], ensure_ascii=False))
        self.assertNotIn("stdout_tail", json.dumps(current["acceptance"], ensure_ascii=False))
        self.assertTrue((self.data_dir / current["acceptance"]["brief"]).exists())

    def test_no_profile_is_explicitly_not_run_and_never_done(self) -> None:
        task = self.store.create_task("no profile", owner="executor", category="misc", workspace=str(self.workspace))
        out = run_acceptance(self.store, task_id=task["task_id"], task_type="misc")
        self.assertEqual(out["status"], "not_run")
        self.assertFalse(out["ran"])
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(current["status"], "review")
        self.assertEqual(current["acceptance"]["status"], "not_run")

    def test_explicit_allowlisted_python_command_runs(self) -> None:
        self.make_test_file(self.workspace)
        self.write_supervision({
            "verification": {
                "allowed_workspace_roots": [str(self.data_dir)],
                "allowed_executables": ["python.exe", "python", "python3", "node"],
            }
        })
        task = self.store.create_task("explicit acceptance", owner="executor", workspace=str(self.workspace))
        out = run_acceptance(
            self.store, task_id=task["task_id"],
            explicit_commands=["python -m unittest discover -s ."],
            mode="explicit",
        )
        self.assertEqual(out["status"], "passed")

    def test_disallowed_executable_and_workspace_are_blocked(self) -> None:
        self.write_supervision({
            "verification": {
                "allowed_workspace_roots": [str(self.data_dir / "allowed")],
                "allowed_executables": ["python.exe", "python", "node"],
                "explicit_allowlist": ["node tests/browser_acceptance.cjs"],
                "task_types": {
                    "frontend": {"commands": [[sys.executable, "-m", "unittest", "discover", "-s", "."]]},
                },
            }
        })
        task = self.store.create_task("blocked", owner="executor", category="frontend", workspace=str(self.workspace))
        out = run_acceptance(self.store, task_id=task["task_id"], task_type="frontend")
        self.assertEqual(out["status"], "blocked")
        self.assertIn(out["reason"], ("workspace_outside_allowed_roots", "no_verification_configured"))

        bad = run_acceptance(self.store, task_id=task["task_id"], explicit_commands=["cmd /c echo nope"])
        self.assertEqual(bad["status"], "blocked")
        self.assertEqual(bad["reason"], "command_not_allowlisted")

    def test_dispatch_runs_task_type_profile(self) -> None:
        self.make_test_file(self.workspace)
        save_config(self.data_dir, {
            "executors": {
                "dsh": {
                    "command": [sys.executable, "-c", "print('simulated executor')"],
                    "timeout_seconds": 30,
                }
            }
        })
        self.write_supervision({
            "verification": {
                "allowed_workspace_roots": [str(self.data_dir)],
                "allowed_executables": ["python.exe", "python", "python3", "node"],
                "task_types": {
                    "backend": {"commands": [[sys.executable, "-m", "unittest", "discover", "-s", "."]]},
                },
            }
        })
        task = self.store.create_task(
            "dispatch acceptance", owner="executor", category="backend",
            workspace=str(self.workspace),
        )
        result = dispatch_to_executor(
            self.store, "dsh", "simulate", self.workspace,
            execute=True, wait=True, task_id=task["task_id"], task_type="backend",
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["acceptance"]["status"], "passed")
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(current["status"], "done")
        self.assertEqual(current["acceptance"]["status"], "passed")

    def test_automation_endpoint_path_runs_task_type_profile(self) -> None:
        self.make_test_file(self.workspace)
        self.write_supervision({
            "verification": {
                "allowed_workspace_roots": [str(self.data_dir)],
                "allowed_executables": ["python.exe", "python", "python3", "node"],
                "task_types": {
                    "backend": {"commands": [[sys.executable, "-m", "unittest", "discover", "-s", "."]]},
                },
            }
        })
        save_settings(self.data_dir, {"automation": {"auto_accept": True}})
        task = self.store.create_task(
            "automation acceptance", owner="executor", category="backend",
            workspace=str(self.workspace), status="review", stage="review",
        )
        out = run_auto_verification(self.store, task_id=task["task_id"])
        self.assertEqual(out["changed"], 1)
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(current["status"], "done")
        self.assertEqual(current["acceptance"]["status"], "passed")

    def test_default_python_command_resolves_to_sys_executable(self) -> None:
        self.make_test_file(self.workspace)
        self.write_supervision({
            "verification": {
                "allowed_workspace_roots": [str(self.data_dir)],
                "allowed_executables": ["python", "python.exe"],
                "task_types": {
                    "backend": {"commands": [["python", "-m", "unittest", "discover", "-s", "."]]},
                },
            }
        })
        task = self.store.create_task(
            "python alias", owner="executor", category="backend", workspace=str(self.workspace),
        )
        plan = resolve_verification_plan(
            self.data_dir, task_id=task["task_id"], workspace=self.workspace,
            task_type="backend", mode="auto",
        )
        self.assertTrue(plan["ok"], plan)
        self.assertEqual(plan["commands"][0]["argv"][0], sys.executable)
        out = run_acceptance(self.store, task_id=task["task_id"], task_type="backend")
        self.assertEqual(out["status"], "passed")

    def test_explicit_allowlist_requires_token_boundary_and_trusted_path(self) -> None:
        (self.workspace / "node.exe").write_bytes(b"")
        prefix = resolve_verification_plan(
            self.data_dir, task_id="T", workspace=self.workspace,
            explicit_commands=["python -m unittestevil"], mode="explicit",
        )
        self.assertFalse(prefix["ok"])
        self.assertEqual(prefix["reason"], "command_not_allowlisted")

        same_path = resolve_verification_plan(
            self.data_dir, task_id="T", workspace=self.workspace,
            explicit_commands=[[str(self.workspace / "node.exe"), "tests/browser_acceptance.cjs"]],
            mode="explicit",
        )
        self.assertFalse(same_path["ok"])
        self.assertEqual(same_path["reason"], "executable_path_untrusted")

        suffix = resolve_verification_plan(
            self.data_dir, task_id="T", workspace=self.workspace,
            explicit_commands=["node tests/browser_acceptance.cjs.bak"], mode="explicit",
        )
        self.assertFalse(suffix["ok"])
        self.assertEqual(suffix["reason"], "command_not_allowlisted")

    def test_dispatch_validates_explicit_commands_before_receipt(self) -> None:
        save_config(self.data_dir, {
            "executors": {
                "dsh": {
                    "command": [sys.executable, "-c", "print('simulated executor')"],
                    "timeout_seconds": 30,
                }
            }
        })
        self.write_supervision({
            "verification": {
                "allowed_workspace_roots": [str(self.data_dir)],
                "allowed_executables": ["python", "python.exe"],
            }
        })
        task = self.store.create_task(
            "blocked explicit", owner="executor", category="backend", workspace=str(self.workspace),
        )
        result = dispatch_to_executor(
            self.store, "dsh", "simulate", self.workspace,
            execute=True, wait=True, task_id=task["task_id"], task_type="backend",
            verify_commands=["cmd /c echo nope"],
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["verification"]["verdict"], "BLOCKED")
        self.assertEqual(result["verification"]["reason"], "command_not_allowlisted")
        self.assertEqual(result["acceptance"]["status"], "blocked")
        self.assertIn("verification_blocked", result["states"])
        self.assertFalse(list((self.data_dir / "runs").glob("*-receipt.json")))
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(current["status"], "review")
        self.assertFalse(current["receipt_verified"])

    def test_dispatch_blocks_untrusted_workspace_before_receipt(self) -> None:
        allowed = self.data_dir / "allowed"
        allowed.mkdir()
        save_config(self.data_dir, {
            "executors": {
                "dsh": {
                    "command": [sys.executable, "-c", "print('simulated executor')"],
                    "timeout_seconds": 30,
                }
            }
        })
        self.write_supervision({
            "verification": {
                "allowed_workspace_roots": [str(allowed)],
                "allowed_executables": ["python", "python.exe"],
            }
        })
        task = self.store.create_task(
            "outside workspace", owner="executor", category="backend", workspace=str(self.workspace),
        )
        result = dispatch_to_executor(
            self.store, "dsh", "simulate", self.workspace,
            execute=True, wait=True, task_id=task["task_id"], task_type="backend",
            verify_commands=["python -m unittest discover -s ."],
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["verification"]["verdict"], "BLOCKED")
        self.assertEqual(result["verification"]["reason"], "workspace_outside_allowed_roots")
        self.assertFalse(list((self.data_dir / "runs").glob("*-receipt.json")))


class UsageTests(SupervisionTestBase):
    def _fake_dsh_session(self, cwd: Path, created_ms: int, messages: list[dict]) -> Path:
        home = self.data_dir / "dshhome"
        folder = home / "sessions" / encode_workspace(cwd) / f"session-{uuid.uuid4()}"
        folder.mkdir(parents=True)
        path = folder / "session.v4.jsonl"
        lines = [{
            "type": "session", "version": 4, "id": folder.name,
            "createdAt": created_ms, "cwd": str(cwd), "origin": "headless",
            "parentSession": None,
        }]
        for index, message in enumerate(messages, start=1):
            lines.append({
                "type": "turn/start", "seq": index * 2, "time": message["time"],
                "data": {"turn": 1},
            })
            lines.append({
                "type": "assistant/message", "seq": index * 2 + 1, "time": message["time"],
                "data": {
                    "turn": 1, "step": index,
                    "usage": {
                        "inputTokens": message["input"],
                        "cacheReadTokens": message["cached"],
                        "outputTokens": message["output"],
                        "totalTokens": message["input"] + message["cached"] + message["output"],
                    },
                },
            })
        path.write_text("\n".join(json.dumps(line, ensure_ascii=False) for line in lines) + "\n", encoding="utf-8")
        return path

    def test_unique_dsh_session_usage_is_measured_and_not_double_counted(self) -> None:
        now = dt.datetime.now(dt.timezone.utc)
        now_ms = int(now.timestamp() * 1000)
        start = (now - dt.timedelta(seconds=2)).isoformat(timespec="seconds").replace("+00:00", "Z")
        end = (now + dt.timedelta(seconds=5)).isoformat(timespec="seconds").replace("+00:00", "Z")
        with patch.dict(os.environ, {"DSH_HOME": str(self.data_dir / "dshhome")}):
            task = self.store.create_task("usage task", owner="executor", workspace=str(self.workspace))
            before = snapshot_sessions(self.workspace)
            session = self._fake_dsh_session(
                self.workspace, now_ms - 500,
                [
                    {"time": now_ms + 100, "input": 100, "cached": 900, "output": 50},
                    {"time": now_ms + 200, "input": 200, "cached": 1000, "output": 70},
                ],
            )
            self.assertTrue(session.is_file())
            binding = bind_run_session(
                self.store, task_id=task["task_id"], run_id="RUN-USAGE1",
                workspace=self.workspace, before=before,
                started_at=start, ended_at=end,
            )
            self.assertEqual(binding.get("quality"), "measured")
            first = refresh_usage(self.store, task_ids=[task["task_id"]])
            self.assertEqual(first["dsh_ingested"], 1)
            second = refresh_usage(self.store, task_ids=[task["task_id"]])
            self.assertEqual(second["dsh_ingested"], 0)
            events = [
                json.loads(line) for line in (self.data_dir / "cost-events.jsonl").read_text(encoding="utf-8").splitlines()
            ]
            usage = task_usage(task, events, {}, {"currency": "USD", "unit": "per_1m_tokens", "rates": {
                "dsh": {"input": 1.0, "cache_read": 0.1, "output": 2.0},
            }})
            self.assertTrue(usage["dsh"]["available"])
            self.assertEqual(usage["dsh"]["input"], 300)   # uncached input only
            self.assertEqual(usage["dsh"]["cached"], 1900)
            self.assertEqual(usage["dsh"]["output"], 120)
            self.assertEqual(usage["dsh"]["calls"], 2)
            self.assertTrue(usage["dsh"]["fee"]["available"])
            self.assertIsNone(usage["codex"]["input"])

    def test_codex_bound_turn_uses_token_count_diff(self) -> None:
        fake_home = self.data_dir / "home"
        rollout_dir = fake_home / ".codex" / "sessions" / "2026" / "12" / "14"
        rollout_dir.mkdir(parents=True)
        turn = str(uuid.uuid4())
        rollout = rollout_dir / f"rollout-2026-12-14T00-00-00-{uuid.uuid4()}.jsonl"
        base = 1_797_160_000_000
        rows = [
            {"timestamp": "2026-12-14T00:00:00.000Z", "type": "event_msg", "payload": {
                "type": "token_count", "info": {"total_token_usage": {
                    "input_tokens": 700, "cached_input_tokens": 100, "output_tokens": 50, "total_tokens": 750,
                }}}},
            {"timestamp": "2026-12-14T00:00:01.000Z", "type": "event_msg", "payload": {
                "type": "task_started", "turn_id": turn, "turn_attribution": {"turn_id": turn},
            }},
            {"timestamp": "2026-12-14T00:00:02.000Z", "type": "event_msg", "payload": {
                "type": "token_count", "info": {"total_token_usage": {
                    "input_tokens": 1200, "cached_input_tokens": 300, "output_tokens": 100, "total_tokens": 1300,
                }}}},
            {"timestamp": "2026-12-14T00:00:03.000Z", "type": "event_msg", "payload": {
                "type": "task_complete", "turn_id": turn,
            }},
        ]
        rollout.write_text("\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8")
        task = self.store.create_task("codex usage", owner="executor")
        (self.data_dir / "codex-progress").mkdir(exist_ok=True)
        (self.data_dir / "codex-progress" / f"{turn}.json").write_text(
            json.dumps({"task": task["task_id"], "session": "2026/12/14/" + rollout.name}),
            encoding="utf-8",
        )
        with patch.dict(os.environ, {"USERPROFILE": str(fake_home), "HOME": str(fake_home)}):
            out = refresh_usage(self.store, task_ids=[task["task_id"]])
        self.assertEqual(out["codex_ingested"], 1)
        events = [
            json.loads(line) for line in (self.data_dir / "cost-events.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        usage = task_usage(task, events, {}, {"currency": "USD", "unit": "per_1m_tokens", "rates": {
            "codex": {"input": 1.0, "cache_read": 0.1, "output": 2.0},
        }})
        self.assertTrue(usage["codex"]["available"])
        self.assertEqual(usage["codex"]["input"], 300)    # (1200-800) - (300-100)
        self.assertEqual(usage["codex"]["cached"], 200)
        self.assertEqual(usage["codex"]["output"], 50)
        self.assertEqual(usage["codex"]["calls"], 1)

    def test_run_windows_classifies_each_round_and_skips_open_windows(self) -> None:
        task = {
            "task_id": "T-WINDOWS",
            "status": "in_progress",
            "rework_count": 1,
            "events": [
                {"kind": "dispatch", "at": "2026-01-01T00:00:00Z"},
                {"kind": "executor_end", "at": "2026-01-01T00:05:00Z"},
                {"kind": "rework", "at": "2026-01-01T00:10:00Z"},
                {"kind": "executor_end", "at": "2026-01-01T00:30:00Z"},
            ],
        }
        dispatches = [
            {"task_id": "T-WINDOWS", "kind": "dispatch", "at": "2026-01-01T00:00:00Z",
             "summary": "[RUN-FIRST] first"},
            {"task_id": "T-WINDOWS", "kind": "dispatch", "at": "2026-01-01T00:20:00Z",
             "summary": "[RUN-SECOND] second"},
        ]
        windows = _run_windows(task, dispatches)
        self.assertEqual([row["phase"] for row in windows], ["develop", "rework"])
        self.assertFalse(any(row["open"] for row in windows))

        open_task = {
            "task_id": "T-OPEN",
            "status": "in_progress",
            "events": [{"kind": "dispatch", "at": "2026-01-01T00:00:00Z"}],
        }
        open_windows = _run_windows(open_task, [{
            "task_id": "T-OPEN", "kind": "dispatch", "at": "2026-01-01T00:00:00Z",
            "summary": "[RUN-OPEN] running",
        }])
        self.assertTrue(open_windows[0]["open"])
        self.assertIsNone(open_windows[0]["end"])

    def test_run_windows_sorts_reversed_dispatches_and_uses_run_receipts(self) -> None:
        task = {
            "task_id": "T-REVERSED",
            "status": "done",
            "updated_at": "2026-01-01T00:40:00Z",
            "events": [
                {"kind": "executor_end", "at": "2026-01-01T00:09:00Z"},
                {"kind": "review", "at": "2026-01-01T00:15:00Z"},
                {"kind": "review", "at": "2026-01-01T00:35:00Z"},
            ],
        }
        # Store.get_dispatches() returns newest first; receipts carry the same
        # run id as their dispatch and define the authoritative end.
        dispatches = [
            {"task_id": "T-REVERSED", "kind": "receipt", "at": "2026-01-01T00:30:00Z",
             "summary": "[RUN-TWO] Executor finished"},
            {"task_id": "T-REVERSED", "kind": "dispatch", "at": "2026-01-01T00:20:00Z",
             "summary": "[RUN-TWO] second"},
            {"task_id": "T-REVERSED", "kind": "receipt", "at": "2026-01-01T00:10:00Z",
             "summary": "[RUN-ONE] Executor finished"},
            {"task_id": "T-REVERSED", "kind": "dispatch", "at": "2026-01-01T00:00:00Z",
             "summary": "[RUN-ONE] first"},
        ]
        windows = _run_windows(task, dispatches)
        self.assertEqual([row["run_id"] for row in windows], ["RUN-ONE", "RUN-TWO"])
        self.assertEqual([row["start"] for row in windows],
                         ["2026-01-01T00:00:00Z", "2026-01-01T00:20:00Z"])
        self.assertEqual([row["end"] for row in windows],
                         ["2026-01-01T00:10:00Z", "2026-01-01T00:30:00Z"])
        self.assertFalse(any(row["open"] for row in windows))

    def test_detect_run_session_excludes_sessions_created_after_window(self) -> None:
        now_ms = int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)
        start_ms = now_ms - 20_000
        end_ms = now_ms - 10_000
        start = dt.datetime.fromtimestamp(start_ms / 1000, dt.timezone.utc).isoformat(
            timespec="seconds").replace("+00:00", "Z")
        end = dt.datetime.fromtimestamp(end_ms / 1000, dt.timezone.utc).isoformat(
            timespec="seconds").replace("+00:00", "Z")
        with patch.dict(os.environ, {"DSH_HOME": str(self.data_dir / "dshhome")}):
            selected = self._fake_dsh_session(
                self.workspace, start_ms + 500,
                [{"time": start_ms + 1000, "input": 10, "cached": 100, "output": 5}],
            )
            for created in (now_ms - 4000, now_ms - 2000, now_ms):
                self._fake_dsh_session(
                    self.workspace, created,
                    [{"time": created + 100, "input": 1, "cached": 1, "output": 1}],
                )
            binding = detect_run_session(
                "T-FUTURE", "RUN-FUTURE", self.workspace, {}, start, end,
            )
        self.assertEqual(binding.get("quality"), "measured")
        self.assertEqual(binding.get("session_id"), selected.parent.name)

    def test_detect_run_session_keeps_overlapping_sessions_ambiguous(self) -> None:
        now_ms = int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)
        start_ms = now_ms - 20_000
        end_ms = now_ms - 10_000
        start = dt.datetime.fromtimestamp(start_ms / 1000, dt.timezone.utc).isoformat(
            timespec="seconds").replace("+00:00", "Z")
        end = dt.datetime.fromtimestamp(end_ms / 1000, dt.timezone.utc).isoformat(
            timespec="seconds").replace("+00:00", "Z")
        with patch.dict(os.environ, {"DSH_HOME": str(self.data_dir / "dshhome")}):
            for created in (start_ms + 500, start_ms + 1500):
                self._fake_dsh_session(
                    self.workspace, created,
                    [{"time": created + 100, "input": 1, "cached": 1, "output": 1}],
                )
            binding = detect_run_session(
                "T-OVERLAP", "RUN-OVERLAP", self.workspace, {}, start, end,
            )
        self.assertEqual(binding.get("quality"), "ambiguous")
        self.assertEqual(binding.get("reason"), "multiple_candidate_sessions")
        self.assertEqual(binding.get("candidate_count"), 2)
        self.assertNotIn("path_rel", binding)

    def test_backfill_reversed_dispatches_binds_each_round_once(self) -> None:
        now_ms = int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)
        runs = [("RUN-A", -60_000, -50_000), ("RUN-B", -40_000, -30_000), ("RUN-C", -20_000, -10_000)]

        def iso(value: int) -> str:
            return dt.datetime.fromtimestamp(value / 1000, dt.timezone.utc).isoformat(
                timespec="seconds").replace("+00:00", "Z")

        with patch.dict(os.environ, {"DSH_HOME": str(self.data_dir / "dshhome")}):
            task = self.store.create_task(
                "multi round backfill", owner="executor", workspace=str(self.workspace),
            )
            for _run_id, offset_start, _offset_end in runs:
                start_ms = now_ms + offset_start
                self._fake_dsh_session(
                    self.workspace, start_ms + 500,
                    [{"time": start_ms + 1000, "input": 10, "cached": 100, "output": 5}],
                )
            # Append-only dispatches file: chronological on disk, newest first
            # through Store.get_dispatches().
            rows = []
            for run_id, offset_start, offset_end in runs:
                rows.append({"task_id": task["task_id"], "kind": "dispatch",
                             "at": iso(now_ms + offset_start), "summary": f"[{run_id}] start"})
                rows.append({"task_id": task["task_id"], "kind": "receipt",
                             "at": iso(now_ms + offset_end), "summary": f"[{run_id}] Executor finished"})
            (self.data_dir / "dispatches.jsonl").write_text(
                "\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8",
            )
            first = refresh_usage(self.store, task_ids=[task["task_id"]], backfill=True)
            second = refresh_usage(self.store, task_ids=[task["task_id"]], backfill=True)

        self.assertEqual(first["backfilled"], 3)
        self.assertEqual(first["dsh_ingested"], 3)
        self.assertEqual(second["backfilled"], 0)
        self.assertEqual(second["dsh_ingested"], 0)
        bindings = load_bindings(self.data_dir)[task["task_id"]]
        self.assertEqual(len(bindings), 3)
        self.assertEqual({row["run_id"] for row in bindings}, {"RUN-A", "RUN-B", "RUN-C"})
        self.assertEqual(len({row["path_rel"] for row in bindings}), 3)
        events = [
            json.loads(line) for line in (self.data_dir / "cost-events.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        usage = task_usage(task, events, {}, {})
        self.assertEqual(usage["dsh"]["calls"], 3)
        self.assertEqual(usage["dsh"]["input"], 30)
        self.assertEqual(usage["dsh"]["cached"], 300)
        self.assertEqual(usage["dsh"]["output"], 15)

    def test_backfill_does_not_lock_partial_open_window(self) -> None:
        task = self.store.create_task(
            "open window", owner="executor", workspace=str(self.workspace),
        )
        dispatches = [{
            "task_id": task["task_id"], "kind": "dispatch", "at": "2026-01-01T00:00:00Z",
            "summary": "[RUN-OPEN] still running",
        }]
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(_backfill_task(self.store, current, dispatches), 0)
        self.assertEqual(load_bindings(self.data_dir), {})

    def _write_rollout(self, rows: list[dict]) -> Path:
        path = self.data_dir / "rollout-test.jsonl"
        path.write_text("\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8")
        return path

    def _token_row(self, second: int, input_tokens: int, cached: int, output: int, turn: str | None = None) -> dict:
        payload = {
            "type": "token_count",
            "info": {"total_token_usage": {
                "input_tokens": input_tokens, "cached_input_tokens": cached,
                "output_tokens": output, "total_tokens": input_tokens + cached + output,
            }},
        }
        if turn:
            payload["turn_id"] = turn
        return {
            "timestamp": f"2026-12-14T00:00:{second:02d}.000Z",
            "type": "event_msg",
            "payload": payload,
        }

    def test_codex_turn_rejects_missing_baseline_crossing_and_reset(self) -> None:
        turn = str(uuid.uuid4())
        start = {"timestamp": "2026-12-14T00:00:01.000Z", "type": "event_msg",
                 "payload": {"type": "task_started", "turn_id": turn}}
        complete = {"timestamp": "2026-12-14T00:00:09.000Z", "type": "event_msg",
                    "payload": {"type": "task_complete", "turn_id": turn}}

        missing = self._write_rollout([
            start,
            self._token_row(2, 1200, 300, 100),
            complete,
        ])
        self.assertIsNone(codex_turn_usage(missing, turn))

        crossing = self._write_rollout([
            self._token_row(0, 700, 100, 50),
            start,
            self._token_row(2, 1200, 300, 100, turn=str(uuid.uuid4())),
            complete,
        ])
        self.assertIsNone(codex_turn_usage(crossing, turn))

        reset = self._write_rollout([
            self._token_row(0, 700, 100, 50),
            start,
            self._token_row(2, 1200, 300, 100),
            self._token_row(3, 900, 200, 80),
            complete,
        ])
        self.assertIsNone(codex_turn_usage(reset, turn))

    def test_incomplete_codex_turn_is_accounted_on_next_local_refresh(self) -> None:
        fake_home = self.data_dir / "home"
        rollout_dir = fake_home / ".codex" / "sessions" / "2026" / "12" / "14"
        rollout_dir.mkdir(parents=True)
        turn = str(uuid.uuid4())
        rollout = rollout_dir / f"rollout-2026-12-14T00-00-00-{uuid.uuid4()}.jsonl"
        base_row = {"timestamp": "2026-12-14T00:00:00.000Z", "type": "event_msg", "payload": {
            "type": "token_count", "info": {"total_token_usage": {
                "input_tokens": 700, "cached_input_tokens": 100, "output_tokens": 50, "total_tokens": 750,
            }}}}
        start_row = {"timestamp": "2026-12-14T00:00:01.000Z", "type": "event_msg",
                     "payload": {"type": "task_started", "turn_id": turn}}
        token_row = {"timestamp": "2026-12-14T00:00:02.000Z", "type": "event_msg", "payload": {
            "type": "token_count", "info": {"total_token_usage": {
                "input_tokens": 1200, "cached_input_tokens": 300, "output_tokens": 100, "total_tokens": 1300,
            }}}}
        complete_row = {"timestamp": "2026-12-14T00:00:03.000Z", "type": "event_msg",
                        "payload": {"type": "task_complete", "turn_id": turn}}
        rollout.write_text("\n".join(json.dumps(row) for row in (base_row, start_row, token_row)) + "\n", encoding="utf-8")
        task = self.store.create_task("codex delayed", owner="executor")
        (self.data_dir / "codex-progress").mkdir(exist_ok=True)
        (self.data_dir / "codex-progress" / f"{turn}.json").write_text(
            json.dumps({"task": task["task_id"], "session": "2026/12/14/" + rollout.name}),
            encoding="utf-8",
        )
        with patch.dict(os.environ, {"USERPROFILE": str(fake_home), "HOME": str(fake_home)}):
            first = refresh_usage(self.store, task_ids=[task["task_id"]])
            self.assertEqual(first["codex_ingested"], 0)
            self.assertEqual(first["codex_skipped"], 1)
            with rollout.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(complete_row) + "\n")
            second = refresh_usage(self.store, task_ids=[task["task_id"]])
            third = refresh_usage(self.store, task_ids=[task["task_id"]])
        self.assertEqual(second["codex_ingested"], 1)
        self.assertEqual(third["codex_ingested"], 0)
        events = [
            json.loads(line) for line in (self.data_dir / "cost-events.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        usage = task_usage(task, events, {}, {})
        self.assertEqual(usage["codex"]["calls"], 1)

    def test_multiple_dsh_runs_are_accounted_once(self) -> None:
        now = dt.datetime.now(dt.timezone.utc)
        now_ms = int(now.timestamp() * 1000)
        with patch.dict(os.environ, {"DSH_HOME": str(self.data_dir / "dshhome")}):
            task = self.store.create_task("multi dsh", owner="executor", workspace=str(self.workspace))
            home = self.data_dir / "dshhome"
            first = self._fake_dsh_session(
                self.workspace, now_ms - 5000,
                [{"time": now_ms - 4000, "input": 100, "cached": 900, "output": 50}],
            )
            second = self._fake_dsh_session(
                self.workspace, now_ms - 2000,
                [{"time": now_ms - 1000, "input": 200, "cached": 1000, "output": 70}],
            )
            save_bindings(self.data_dir, {
                task["task_id"]: [
                    {"provider": "dsh", "session_id": "s1", "path_rel": first.relative_to(home).as_posix(),
                     "run_id": "RUN-1", "phase": "develop", "start_ms": now_ms - 5000,
                     "end_ms": now_ms - 3000, "quality": "measured"},
                    {"provider": "dsh", "session_id": "s2", "path_rel": second.relative_to(home).as_posix(),
                     "run_id": "RUN-2", "phase": "rework", "start_ms": now_ms - 2000,
                     "end_ms": now_ms, "quality": "measured"},
                ]
            })
            first_refresh = refresh_usage(self.store, task_ids=[task["task_id"]])
            second_refresh = refresh_usage(self.store, task_ids=[task["task_id"]])
        self.assertEqual(first_refresh["dsh_ingested"], 2)
        self.assertEqual(second_refresh["dsh_ingested"], 0)
        events = [
            json.loads(line) for line in (self.data_dir / "cost-events.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        usage = task_usage(task, events, {}, {})
        self.assertEqual(usage["dsh"]["calls"], 2)


class SupervisionContractTests(SupervisionTestBase):
    def test_contract_fields_history_excludes_autopass_and_recommendation_is_manual(self) -> None:
        first = self.store.create_task("frontend one", owner="executor", category="frontend", executor="dsh", initiator="codex")
        second = self.store.create_task("frontend two", owner="executor", category="frontend", executor="codex")
        # Explicit first acceptance with real evidence.
        self.store.append_task_event(first["task_id"], "review", "提交验收")
        self.store.update_task(first["task_id"], status="done")
        tasks = self.store.get_tasks()
        for task in tasks:
            if task["task_id"] == first["task_id"]:
                task["acceptance"] = {
                    "status": "passed", "ran": True, "passed": 1, "failed": 0, "skipped": 0,
                    "evidence": {"kind": "acceptance", "not_supervisor_review": True},
                }
                task["acceptance_history"] = [task["acceptance"]]
            if task["task_id"] == second["task_id"]:
                task["acceptance"] = {
                    "status": "passed", "ran": False, "passed": 0, "failed": 0, "skipped": 0,
                    "evidence": {"kind": "auto_pass", "not_supervisor_review": True},
                }
                task["acceptance_history"] = [task["acceptance"]]
        (self.data_dir / "tasks.json").write_text(json.dumps(tasks, ensure_ascii=False), encoding="utf-8")
        out = build_supervision(self.store, category="frontend", refresh=False)
        self.assertIn("tasks", out)
        row = out["tasks"][first["task_id"]]
        for key in ("checks", "usage", "repairs", "warnings"):
            self.assertIn(key, row)
        for key in ("status", "passed", "failed", "skipped", "evidence"):
            self.assertIn(key, row["checks"])
        for key in ("codex", "dsh"):
            self.assertIn(key, row["usage"])
        self.assertEqual(out["history"][0]["samples"], 1)
        self.assertEqual(out["history"][0]["passed"], 1)
        self.assertEqual(out["recommendation"]["executor"], "codex")
        self.assertTrue(out["recommendation"]["manual_confirmation_required"])
        self.assertFalse(out["recommendation"]["auto_dispatch"])
        self.assertIn("reason", out["recommendation"])
        self.assertIn("confidence", out["recommendation"])

    def test_read_only_http_contract(self) -> None:
        task = self.store.create_task("frontend http", owner="executor", category="frontend", executor="dsh", initiator="codex")
        app = TriBodyApp(self.data_dir, demo_mode=False, listen_host="127.0.0.1", listen_port=0)
        server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(app))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            with patch("tribody.supervision.refresh_usage", side_effect=AssertionError("GET must be read-only")):
                with urllib.request.urlopen(f"{base}/api/supervision?category=frontend", timeout=5) as response:
                    self.assertEqual(response.status, 200)
                    body = json.loads(response.read().decode())
            self.assertTrue(body["ok"])
            self.assertIn(task["task_id"], body["tasks"])
            row = body["tasks"][task["task_id"]]
            self.assertIn("checks", row)
            self.assertIn("usage", row)
            self.assertIn("recommendation", body)
            self.assertIn("auto_history", body)
            self.assertEqual(body["history_basis"], "main_control_first_review")
            self.assertFalse(body["recommendation"]["auto_dispatch"])
            post = urllib.request.Request(
                f"{base}/api/supervision", data=b"{}", method="POST",
                headers={"Content-Type": "application/json"},
            )
            with self.assertRaises(urllib.error.HTTPError) as raised:
                urllib.request.urlopen(post, timeout=5)
            self.assertEqual(raised.exception.code, 404)
        finally:
            server.shutdown()
            server.server_close()

    def test_mode_prefers_actual_executor_over_dispatch_decision(self) -> None:
        self.assertEqual(_mode({"executor": "dsh", "dispatch_decision": {"chosen": "codex"}}), "dsh")
        self.assertEqual(_mode({"executor": "codex", "dispatch_decision": {"chosen": "dsh"}}), "direct")
        self.assertEqual(_mode({"dispatch_decision": {"chosen": "codex"}}), "direct")
        self.assertEqual(_mode({"initiator": "codex"}), "dsh")

    def _mode_task(self, task_id: str, executor: str, rework: int = 0) -> dict:
        return {
            "task_id": task_id, "executor": executor, "category": "backend",
            "rework_count": rework,
            "events": [
                {"kind": "review", "at": "2026-01-01T00:10:00Z"},
                {"kind": "done", "at": "2026-01-01T00:20:00Z"},
            ],
        }

    def _usage_row(self, codex: dict | None = None, dsh: dict | None = None, duration: int = 1000) -> dict:
        usage: dict = {}
        if codex is not None:
            usage["codex"] = {"available": True, **codex}
        if dsh is not None:
            usage["dsh"] = {"available": True, **dsh}
        return {
            "usage": usage,
            "durations": {"total_ms": duration},
            "checks": {"total": 1},
        }

    def test_mode_metrics_adds_providers_per_task_and_caps_rework_rate(self) -> None:
        tasks = [
            self._mode_task("T-M1", "dsh", rework=5),
            self._mode_task("T-M2", "dsh", rework=0),
        ]
        by_task = {
            "T-M1": self._usage_row(
                codex={"input": 100, "output": 50, "fee": {"available": True, "amount": 1.0}},
                dsh={"input": 20, "output": 10, "fee": {"available": True, "amount": 0.5}},
                duration=1000,
            ),
            "T-M2": self._usage_row(
                dsh={"input": 30, "output": 10, "fee": {"available": True, "amount": 0.3}},
                duration=2000,
            ),
        }
        row = _mode_metrics(tasks, by_task)["dsh"]
        self.assertEqual(row["samples"], 2)
        self.assertEqual(row["first_samples"], 2)
        self.assertEqual(row["avg_codex_new_tokens"], 150)
        self.assertEqual(row["avg_dsh_tokens"], 35)
        self.assertEqual(row["avg_input_tokens"], 75)
        self.assertEqual(row["avg_output_tokens"], 35)
        self.assertEqual(row["avg_fee"], 0.9)
        self.assertEqual(row["rework_rate"], 0.5)
        self.assertLessEqual(row["rework_rate"], 1.0)
        self.assertEqual(row["rework_tasks"], 1)

    def test_mode_metrics_does_not_compare_incomplete_fee_samples(self) -> None:
        tasks = [self._mode_task("T-F1", "dsh")]
        by_task = {
            "T-F1": self._usage_row(
                codex={"input": 100, "output": 50, "fee": {"available": False, "amount": None}},
                dsh={"input": 20, "output": 10, "fee": {"available": True, "amount": 0.5}},
            ),
        }
        row = _mode_metrics(tasks, by_task)["dsh"]
        self.assertIsNone(row["avg_fee"])
        self.assertEqual(row["fee_samples"], 0)

    def test_history_separates_program_checks_from_main_review(self) -> None:
        auto_task = self.store.create_task(
            "program only", owner="executor", category="backend", status="done",
        )
        main_task = self.store.create_task(
            "reviewed", owner="executor", category="backend",
        )
        self.store.append_task_event(main_task["task_id"], "review", "提交验收", at="2026-01-01T00:10:00Z")
        self.store.append_task_event(main_task["task_id"], "done", "验收通过", at="2026-01-01T00:20:00Z")
        tasks = self.store.get_tasks()
        for task in tasks:
            if task["task_id"] == auto_task["task_id"]:
                acceptance = {
                    "status": "passed", "ran": True, "passed": 1, "failed": 0, "skipped": 0,
                    "checked_at": "2026-01-01T00:05:00Z",
                    "evidence": {"kind": "acceptance", "not_supervisor_review": True},
                }
                task["acceptance"] = acceptance
                task["acceptance_history"] = [acceptance]
        (self.data_dir / "tasks.json").write_text(json.dumps(tasks, ensure_ascii=False), encoding="utf-8")
        out = build_supervision(self.store, category="backend", refresh=False)
        self.assertIsNone(out["tasks"][auto_task["task_id"]]["first_result"])
        self.assertEqual(out["tasks"][auto_task["task_id"]]["auto_result"]["status"], "passed")
        self.assertEqual(out["tasks"][main_task["task_id"]]["first_result"]["status"], "passed")
        history = next(row for row in out["history"] if row["category"] == "backend")
        auto_history = next(row for row in out["auto_history"] if row["category"] == "backend")
        self.assertEqual(history["samples"], 1)
        self.assertEqual(history["passed"], 1)
        self.assertEqual(auto_history["samples"], 1)
        self.assertEqual(auto_history["passed"], 1)

    def test_recommendation_does_not_force_dsh_for_high_risk(self) -> None:
        out = _recommendation([], [], {}, category="frontend", title="visual css", risk="high")
        self.assertEqual(out["executor"], "codex")
        self.assertTrue(out["low_sample"])
        self.assertFalse(out["comparison"]["available"])
        self.assertIn("高风险", out["reason"])

    def _comparison_tasks(self) -> tuple[list[dict], dict]:
        tasks = []
        by_task = {}
        for index in range(3):
            direct = self._mode_task(f"T-D{index}", "codex")
            dsh = self._mode_task(f"T-S{index}", "dsh")
            tasks.extend([direct, dsh])
            by_task[direct["task_id"]] = self._usage_row(
                codex={"input": 100, "output": 50, "fee": {"available": True, "amount": 0.1}},
                duration=1000,
            )
            by_task[dsh["task_id"]] = self._usage_row(
                codex={"input": 30, "output": 20, "fee": {"available": True, "amount": 0.05}},
                dsh={"input": 200, "output": 100, "fee": {"available": True, "amount": 0.15}},
                duration=2000,
            )
        return tasks, by_task

    def test_recommendation_compares_measured_tokens_fees_and_time(self) -> None:
        tasks, by_task = self._comparison_tasks()
        history = [{"category": "backend", "samples": 6, "passed": 6, "returned": 0}]
        out = _recommendation(tasks, history, by_task, category="backend")
        self.assertTrue(out["comparison"]["available"])
        self.assertTrue(out["comparison"]["fee_ready"])
        self.assertTrue(out["comparison"]["time_ready"])
        self.assertIn("实测对比", out["reason"])
        self.assertIn("费用", out["reason"])
        self.assertEqual(out["confidence"], "medium")
        self.assertIsNotNone(out["comparison"]["details"]["direct"]["avg_fee"])
        self.assertIsNotNone(out["comparison"]["details"]["dsh"]["avg_dsh_tokens"])

    def test_recommendation_omits_fee_when_rate_missing(self) -> None:
        tasks, by_task = self._comparison_tasks()
        for row in by_task.values():
            for provider in ("codex", "dsh"):
                if provider in row["usage"]:
                    row["usage"][provider]["fee"] = {"available": False, "amount": None}
        history = [{"category": "backend", "samples": 6, "passed": 6, "returned": 0}]
        out = _recommendation(tasks, history, by_task, category="backend")
        self.assertFalse(out["comparison"]["fee_ready"])
        self.assertIsNone(out["comparison"]["details"]["direct"]["avg_fee"])
        self.assertIn("未比较费用", out["reason"])


class RepairTests(SupervisionTestBase):
    def _task(self) -> dict:
        return {
            "task_id": "T-R1", "executor": "dsh", "rework_count": 0,
            "repair": {"attempts": 0, "last_fingerprint": "", "repeated": 0},
        }

    def _acceptance(self, failed: int = 1) -> dict:
        return {
            "status": "failed", "ran": True, "passed": 0, "failed": failed,
            "evidence": {"checks": [{"label": "node tests/browser_acceptance.cjs", "ok": False, "exit_code": 1, "output_sha256": "sha256:x"}]},
        }

    def test_limits_and_same_executor_enforcement(self) -> None:
        settings = {"automation": {"auto_repair": True}}
        config = {"supervision": {"automation": {
            "auto_repair": True, "max_repairs": 2, "max_repeat_fingerprint": 2,
            "repair_budget_tokens": 100, "repair_requires_checks": True, "low_quota_pct": 15,
        }}}
        task = self._task()
        allowed = decide_repair(task, self._acceptance(), settings, config, {}, trigger="auto", executor_name="dsh")
        self.assertTrue(allowed["allowed"])
        self.assertEqual(allowed["kind"], "autonomous_repair")

        mismatch = decide_repair(task, self._acceptance(), settings, config, {}, trigger="auto", executor_name="codex")
        self.assertFalse(mismatch["allowed"])
        self.assertIn("executor_mismatch", mismatch["blockers"])

        threshold = decide_repair(task, self._acceptance(), settings, config, {"hub": {"remaining_pct": 5}})
        self.assertFalse(threshold["allowed"])
        self.assertIn("hub_quota_low", threshold["blockers"])

        budget = self._task()
        budget["repair_tokens_used"] = 100
        blocked = decide_repair(budget, self._acceptance(), settings, config, {})
        self.assertFalse(blocked["allowed"])
        self.assertIn("repair_budget_exceeded", blocked["blockers"])

    def test_repeated_fingerprint_and_no_progress_block(self) -> None:
        settings = {"automation": {"auto_repair": True}}
        config = {"supervision": {"automation": {
            "auto_repair": True, "max_repairs": 5, "max_repeat_fingerprint": 2,
            "repair_budget_tokens": 100000, "repair_requires_checks": True, "low_quota_pct": 15,
        }}}
        task = self._task()
        task["repair"] = {
            "attempts": 1,
            "last_fingerprint": "PENDING",
            "repeated": 1,
            "last_check_counts": {"passed": 0, "failed": 1},
        }
        first = decide_repair(task, self._acceptance(), settings, config, {})
        task["repair"]["last_fingerprint"] = first["fingerprint"]
        task["repair"]["repeated"] = 1
        second = decide_repair(task, self._acceptance(), settings, config, {})
        self.assertFalse(second["allowed"])
        self.assertIn(second["reason"], ("repeat_failure_fingerprint", "no_progress"))


class AutoRepairE2ETests(SupervisionTestBase):
    """Isolated fake executor: no real DSH/Codex process or paid dispatch."""

    def _fake_executor(self, *, always_fail: bool) -> str:
        failing_body = "self.fail('still failing' if " + ("True" if always_fail else "n == 1") + " else 'repaired')"
        passing_body = "self.assertTrue(True)"
        return (
            "import pathlib\n"
            "counter = pathlib.Path('counter.txt')\n"
            "n = int(counter.read_text()) if counter.exists() else 0\n"
            "n += 1\n"
            "counter.write_text(str(n))\n"
            "line = " + repr(failing_body) + " if " + ("True" if always_fail else "n == 1") + " else " + repr(passing_body) + "\n"
            "pathlib.Path('test_state.py').write_text(\n"
            "    'import unittest\\n'\n"
            "    'class T(unittest.TestCase):\\n'\n"
            "    '    def test_state(self):\\n'\n"
            "    '        ' + line + '\\n'\n"
            ")\n"
        )

    def _run(self, *, always_fail: bool, max_repairs: int = 2) -> tuple[dict, dict]:
        code = self._fake_executor(always_fail=always_fail)
        save_config(self.data_dir, {
            "executors": {
                "dsh": {"command": [sys.executable, "-c", code], "timeout_seconds": 30},
            }
        })
        self.write_supervision({
            "verification": {
                "allowed_workspace_roots": [str(self.data_dir)],
                "allowed_executables": ["python", "python.exe"],
                "task_types": {
                    "backend": {"commands": [[sys.executable, "-m", "unittest", "discover", "-s", "."]]},
                },
            },
            "automation": {
                "auto_repair": True,
                "max_repairs": max_repairs,
                "max_repeat_fingerprint": 2,
                "repair_budget_tokens": 200000,
                "repair_requires_checks": True,
                "low_quota_pct": 0,
            },
        })
        save_settings(self.data_dir, {"automation": {"auto_repair": True}})
        task = self.store.create_task(
            "auto repair e2e", owner="executor", category="backend", workspace=str(self.workspace),
        )
        result = dispatch_to_executor(
            self.store, "dsh", "simulate first round", self.workspace,
            execute=True, wait=True, task_id=task["task_id"], task_type="backend",
        )
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        return result, current

    def test_first_failure_repairs_same_task_then_succeeds(self) -> None:
        result, current = self._run(always_fail=False)
        self.assertTrue(result.get("repaired"))
        self.assertEqual(result["task_id"], current["task_id"])
        self.assertTrue(result["ok"])
        self.assertEqual(result["acceptance"]["status"], "passed")
        self.assertEqual(current["status"], "done")
        self.assertEqual(current["repair_count"], 1)
        self.assertFalse(current["repair"]["blocked"])
        self.assertEqual((self.workspace / "counter.txt").read_text(encoding="utf-8"), "2")

    def test_repeated_failure_stops_at_limit(self) -> None:
        result, current = self._run(always_fail=True, max_repairs=1)
        self.assertTrue(result.get("repaired"))
        self.assertFalse(result["ok"])
        self.assertEqual(result["acceptance"]["status"], "failed")
        self.assertEqual(current["status"], "review")
        self.assertEqual(current["repair_count"], 1)
        self.assertTrue(current["repair"]["blocked"])
        self.assertIn("max_repairs_reached", current["repair"]["blockers"])
        self.assertEqual((self.workspace / "counter.txt").read_text(encoding="utf-8"), "2")


if __name__ == "__main__":
    unittest.main()
