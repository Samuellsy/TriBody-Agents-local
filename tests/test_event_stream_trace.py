"""Executor event-stream regression tests. No model calls: a stub emits NDJSON.

Covers the "live thinking process" feature: when the executor is the DSH
headless launcher (or a spec with `event_stream: true`), TriBody must stream the
newline-delimited run events to `data/runs/<run>.events.jsonl` and expose them
through `latest_run_trace` for the cockpit panel under the Executor chip.
"""
import json
import shutil
import sys
import time
import unittest
import uuid
from pathlib import Path

from tribody.executor import dispatch_to_executor, latest_run_trace, parse_event_line, parse_event_stream
from tribody.store import TriBodyStore

_TMP_ROOT = Path(__file__).resolve().parent.parent / ".tmp-tests"

_STUB = """
import json

EVENTS = [
    {"type": "session", "sessionId": "s-1"},
    {"type": "status", "phase": "turn_start", "turn": 1},
    {"type": "status", "phase": "step_start", "turn": 1, "step": 1},
    {"type": "text", "text": "\\u5148\\u770b\\u76ee\\u5f55"},
    {"type": "status", "phase": "step_end", "turn": 1, "step": 1,
     "usage": {"totalTokens": 42}},
    {"type": "status", "phase": "turn_end", "turn": 1},
    {"type": "final", "text": "OK"},
]
for event in EVENTS:
    print(json.dumps(event))
"""


class EventStreamTests(unittest.TestCase):
    def setUp(self):
        _TMP_ROOT.mkdir(parents=True, exist_ok=True)
        self.root = _TMP_ROOT / f"events-{uuid.uuid4().hex[:8]}"
        self.root.mkdir()
        self.script = self.root / "stub_events.py"
        self.script.write_text(_STUB, encoding="utf-8")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_parse_event_stream_normalises_key_nodes(self):
        raw = "\n".join([
            '{"type": "session", "sessionId": "s"}',
            '{"type": "status", "phase": "step_end", "usage": {"totalTokens": 7}}',
            'not-json',
            '{"type": "text", "text": "思考中"}',
            '{"type": "final", "text": "done"}',
        ])
        events = parse_event_stream(raw)
        self.assertEqual([e["kind"] for e in events], ["session", "status", "text", "final"])
        self.assertIn("7 tok", events[1]["label"])
        self.assertEqual(events[2]["label"], "思考中")

    def test_tool_and_thinking_events_are_human_readable(self):
        raw = "\n".join([
            '{"type": "thinking", "text": "First I will inspect the route table."}',
            '{"type": "tool_call", "callId": "c1", "tool": "read_file", "input": {"path": "web/orbit.js"}}',
            '{"type": "tool_result", "callId": "c1", "status": "completed", "result": "ok"}',
            '{"type": "tool_call", "callId": "c2", "tool": "run_shell", "input": {"command": "npm test"}}',
            '{"type": "tool_result", "callId": "c2", "status": "error", "result": "boom"}',
        ])
        events = parse_event_stream(raw)
        self.assertEqual(events[0]["kind"], "thinking")
        self.assertIn("route table", events[0]["label"])
        self.assertEqual(events[1]["kind"], "tool_call")
        self.assertIn("读取文件", events[1]["label"])
        self.assertIn("web/orbit.js", events[1]["label"])
        self.assertEqual(events[2]["label"], "读取文件 完成")
        self.assertIn("运行命令", events[3]["label"])
        self.assertIn("npm test", events[3]["label"])
        self.assertEqual(events[4]["label"], "运行命令 失败")
        self.assertEqual(events[4]["status"], "error")
        self.assertIn("boom", events[4].get("detail", ""))

    def test_tool_name_carries_across_streamed_lines(self) -> None:
        names: dict[str, str] = {}
        first = parse_event_line(
            '{"type": "tool_call", "callId": "c9", "tool": "edit", "input": {"path": "src/a.js"}}',
            names,
        )
        second = parse_event_line(
            '{"type": "tool_result", "callId": "c9", "status": "completed", "result": "ok"}',
            names,
        )
        self.assertIn("修改文件", first["label"])
        self.assertIn("src/a.js", first["label"])
        self.assertEqual(second["label"], "修改文件 完成")

    def test_timeout_stops_a_long_event_stream_run(self):
        slow = self.root / "slow_events.py"
        slow.write_text(
            "import json, time\n"
            "print(json.dumps({'type': 'session', 'sessionId': 's'}), flush=True)\n"
            "time.sleep(60)\n",
            encoding="utf-8",
        )
        store = TriBodyStore(self.root)
        cfg = {
            "executors": {
                "dsh": {
                    "command": [sys.executable, str(slow)],
                    "event_stream": True,
                    "timeout_seconds": 2,
                }
            }
        }
        from unittest.mock import patch

        started = time.monotonic()
        with patch.object(store, "get_config", return_value=cfg):
            result = dispatch_to_executor(
                store, "dsh", "长任务", self.root, execute=True, wait=True
            )
        elapsed = time.monotonic() - started

        self.assertFalse(result["ok"], result)
        self.assertEqual(result["state"], "timeout")
        # The stub would sleep for 60s; the watchdog must end it promptly even
        # when the launcher is wrapped (Windows process-tree kill).
        self.assertLess(elapsed, 30, f"timeout did not stop the run: {elapsed:.1f}s")

    def test_dispatch_streams_events_and_exposes_trace(self):
        store = TriBodyStore(self.root)
        cfg = {
            "executors": {
                "dsh": {
                    "command": [sys.executable, str(self.script), "{prompt}"],
                    "event_stream": True,
                    "timeout_seconds": 60,
                }
            }
        }
        import tribody.executor as executor_mod
        from unittest.mock import patch

        with patch.object(store, "get_config", return_value=cfg):
            result = dispatch_to_executor(
                store, "dsh", "列目录再回答", self.root, execute=True, wait=True
            )

        self.assertTrue(result["ok"], result)
        trace_files = list((self.root / "runs").glob("*.events.jsonl"))
        self.assertEqual(len(trace_files), 1, trace_files)

        trace = latest_run_trace(self.root)
        self.assertIsNotNone(trace)
        kinds = [event["kind"] for event in trace["events"]]
        self.assertEqual(kinds, ["session", "status", "status", "text", "status", "status", "final"])
        self.assertFalse(trace["active"])
        self.assertIn("OK", trace["events"][-1].get("text", ""))

        log = (self.root / "runs" / f"{trace['run_id']}.log").read_text(encoding="utf-8")
        self.assertIn("--- EVENTS ---", log)
        self.assertIn("--- FINAL ---", log)


if __name__ == "__main__":
    unittest.main()