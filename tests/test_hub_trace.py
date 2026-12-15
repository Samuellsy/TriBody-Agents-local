"""Hub stage messages: Antigravity thinking/focus and Codex commentary."""
import json
import os
import shutil
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from tribody.hub_trace import all_hub_traces, latest_hub_trace

_TMP_ROOT = Path(__file__).resolve().parent.parent / ".tmp-tests"


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


class HubTraceTests(unittest.TestCase):
    def setUp(self) -> None:
        _TMP_ROOT.mkdir(parents=True, exist_ok=True)
        self.root = _TMP_ROOT / f"hubtrace-{uuid.uuid4().hex[:8]}"
        self.root.mkdir()
        self.now = datetime.now(timezone.utc)
        self.task = {
            "task_id": "T-HUB001",
            "title": "V1.9-Batch2（真实零依赖）",
            "project": "xintian",
            "initiator": "antigravity",
            "created_at": _iso(self.now - timedelta(hours=1)),
        }
        self.env = {
            "ANTIGRAVITY_HOME": str(self.root / "antigravity"),
            "CODEX_HOME": str(self.root / "codex"),
        }

    def tearDown(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)

    def _write_agy(self, conv: str, lines: list[dict]) -> Path:
        folder = self.root / "antigravity" / "brain" / conv / ".system_generated" / "logs"
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / "transcript.jsonl"
        path.write_text("\n".join(json.dumps(line, ensure_ascii=False) for line in lines), encoding="utf-8")
        return path

    def _write_codex(self, lines: list[dict]) -> Path:
        folder = self.root / "codex" / "sessions" / "2026" / "12" / "15"
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / "rollout-2026-12-15T00-00-00-test.jsonl"
        path.write_text("\n".join(json.dumps(line, ensure_ascii=False) for line in lines), encoding="utf-8")
        return path

    def _trace(self, task=None, *, scope=None, codex_progress=None, allowed=True, tasks=None, preferred=""):
        with patch.dict(os.environ, self.env, clear=False):
            return latest_hub_trace(
                self.root,
                tasks if tasks is not None else [task or self.task],
                [],
                scope if scope is not None else {"active": True, "task_id": (task or self.task)["task_id"]},
                codex_progress or {},
                allowed=allowed,
                preferred_provider=preferred,
            )

    def test_antigravity_thinking_and_focus_are_returned(self) -> None:
        self._write_agy("conv-1", [
            {"type": "USER_INPUT", "content": "请处理 T-HUB001 的验收"},
            {
                "type": "PLANNER_RESPONSE", "step_index": 1,
                "created_at": _iso(self.now - timedelta(minutes=2)),
                "model": "gemini-4-neon-high",
                "thinking": "先确认 V1.9-Batch2 的合并契约，再派执行器。",
                "tool_calls": [{"name": "update_focus", "args": {"focus": "\"Reading V1.9-Batch2 merge contract\""}}],
            },
        ])

        trace = self._trace()

        self.assertIsNotNone(trace)
        self.assertEqual(trace["source"], "antigravity")
        self.assertEqual(trace["model"], "gemini-4-neon-high")
        self.assertTrue(trace["active"])
        kinds = [item["kind"] for item in trace["items"]]
        self.assertIn("thinking", kinds)
        self.assertIn("focus", kinds)
        combined = " ".join(item["text"] for item in trace["items"])
        self.assertIn("合并契约", combined)
        self.assertIn("Reading V1.9-Batch2", combined)
        # The user's prompt and tool arguments never leave the module.
        self.assertNotIn("请处理 T-HUB001", combined)

    def test_unrelated_antigravity_conversation_is_not_attached(self) -> None:
        self._write_agy("conv-other", [
            {"type": "USER_INPUT", "content": "帮我写一份教师评语"},
            {
                "type": "PLANNER_RESPONSE", "step_index": 1,
                "created_at": _iso(self.now - timedelta(minutes=1)),
                "model": "gemini-4-neon-high",
                "thinking": "This is about something else entirely.",
                "tool_calls": [],
            },
        ])

        self.assertIsNone(self._trace())

    def test_codex_rollout_commentary_is_returned(self) -> None:
        at = _iso(self.now - timedelta(minutes=1))
        self._write_codex([
            {"type": "event_msg", "timestamp": at, "payload": {"type": "item_completed", "item": {
                "type": "AgentMessage", "phase": "commentary",
                "content": [{"type": "Text", "text": "准备发送的改动已通过 10 项离线检查。"}],
            }}},
            {"type": "response_item", "payload": {"type": "custom_tool_call",
             "input": "python -m tribody dispatch --exec dsh --initiator codex --prompt-file V1.9-Batch2.md"}},
        ])
        task = dict(self.task, task_id="T-HUB001", initiator="codex")

        trace = self._trace(task)

        self.assertIsNotNone(trace)
        self.assertEqual(trace["source"], "codex")
        self.assertEqual(trace["items"][0]["kind"], "commentary")
        self.assertIn("离线检查", trace["items"][0]["text"])

    def test_bound_codex_progress_wins_over_rollout_scan(self) -> None:
        at = _iso(self.now - timedelta(minutes=1))
        task = dict(self.task, initiator="codex")
        trace = self._trace(task, codex_progress={
            task["task_id"]: [{"at": at, "phase": "commentary", "role": "Codex", "text": "bound commentary"}],
        })
        self.assertIsNotNone(trace)
        self.assertEqual([item["text"] for item in trace["items"]], ["bound commentary"])

    def test_preferred_provider_keeps_the_displayed_hub(self) -> None:
        self._write_agy("conv-1", [
            {"type": "USER_INPUT", "content": "T-HUB001"},
            {"type": "PLANNER_RESPONSE", "step_index": 1,
             "created_at": _iso(self.now), "model": "gemini-4-neon-high",
             "thinking": "Neon stage thought", "tool_calls": []},
        ])
        codex_task = {
            "task_id": "T-CODEX2", "title": "Track 3B", "project": "xintian",
            "initiator": "codex", "created_at": _iso(self.now - timedelta(hours=1)),
        }
        with patch.dict(os.environ, self.env, clear=False):
            trace = latest_hub_trace(
                self.root,
                [self.task, codex_task],
                [],
                {"active": False},
                {codex_task["task_id"]: [{"at": _iso(self.now), "text": "codex bound message"}]},
                allowed=True,
                preferred_provider="Neon",
            )
        self.assertIsNotNone(trace)
        self.assertEqual(trace["source"], "antigravity")
        self.assertEqual(trace["task_id"], "T-HUB001")

    def test_all_hub_traces_exposes_both_sources_for_client_switch(self) -> None:
        self._write_agy("conv-1", [
            {"type": "USER_INPUT", "content": "T-HUB001"},
            {"type": "PLANNER_RESPONSE", "step_index": 1,
             "created_at": _iso(self.now), "model": "gemini-4-neon-high",
             "thinking": "Neon stage thought", "tool_calls": []},
        ])
        codex_task = dict(self.task, task_id="T-CODEX2", title="Track 3B", initiator="codex")
        with patch.dict(os.environ, self.env, clear=False):
            payload = all_hub_traces(
                self.root,
                [self.task, codex_task],
                [],
                {"active": False},
                {codex_task["task_id"]: [{"at": _iso(self.now), "text": "codex note"}]},
                allowed=True,
            )
        sources = payload["sources"]
        self.assertEqual(sources["antigravity"]["task_id"], "T-HUB001")
        self.assertEqual(sources["codex"]["task_id"], "T-CODEX2")

    def test_local_gate_disables_collection(self) -> None:
        self._write_agy("conv-1", [
            {"type": "USER_INPUT", "content": "T-HUB001"},
            {"type": "PLANNER_RESPONSE", "step_index": 1,
             "created_at": _iso(self.now), "model": "gemini-4-neon-high",
             "thinking": "secret thought", "tool_calls": []},
        ])
        self.assertIsNone(self._trace(allowed=False))


if __name__ == "__main__":
    unittest.main()
