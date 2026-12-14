"""Regression tests for the local headless DSH adapter. No model calls."""
import subprocess
import shutil
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from tribody.executor import dispatch_to_executor
from tribody.store import TriBodyStore

_TMP_ROOT = Path(__file__).resolve().parent.parent / ".tmp-tests"


class DirectLauncherTests(unittest.TestCase):
    def test_local_overlay_and_stdin_are_scoped_to_direct_dispatch(self):
        _TMP_ROOT.mkdir(parents=True, exist_ok=True)
        root = _TMP_ROOT / f"launcher-{uuid.uuid4().hex[:8]}"
        root.mkdir()
        try:
            store = TriBodyStore(root)
            launcher = str(Path(__file__).resolve().parents[1] / "bin" / "dsh-headless.cmd")
            # event_stream is off here so this test keeps exercising the plain
            # subprocess.run transport it mocks. Streaming is covered separately
            # by test_event_stream_trace.py.
            cfg = {"executors": {"dsh": {"command": [launcher, "{prompt}"], "event_stream": False}}}
            overlay = root / "dsh-headless.local.yml"
            overlay.write_text("[]", encoding="utf-8")
            brief = '验证 DSH\n包含 "引号" 与 & 符号'
            with patch.object(store, "get_config", return_value=cfg):
                ordinary = dispatch_to_executor(store, "dsh", brief, root)
                self.assertEqual(ordinary["argv"], [launcher, brief])
                with patch("tribody.executor.shutil.which", return_value=launcher), patch(
                    "tribody.executor.subprocess.run",
                    return_value=subprocess.CompletedProcess([], 0, stdout="ok", stderr=""),
                ) as run:
                    result = dispatch_to_executor(
                        store, "dsh", brief, root, initiator="codex", execute=True, wait=False
                    )
                self.assertTrue(result["ok"])
                self.assertEqual(run.call_args.kwargs["input"], brief)
                self.assertIn(str(overlay.resolve()), run.call_args.args[0])
                self.assertEqual(run.call_args.args[0][-1], "-")
                self.assertNotIn(brief, run.call_args.args[0])
                self.assertEqual(store.get_tasks()[0]["status"], "review")
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_missing_dsh_does_not_fall_back_to_codex(self):
        _TMP_ROOT.mkdir(parents=True, exist_ok=True)
        root = _TMP_ROOT / f"launcher-{uuid.uuid4().hex[:8]}"
        root.mkdir()
        try:
            store = TriBodyStore(root)
            result = dispatch_to_executor(store, "dsh", "test", root, initiator="codex")
            self.assertEqual(result["state"], "missing_executor")
        finally:
            shutil.rmtree(root, ignore_errors=True)
