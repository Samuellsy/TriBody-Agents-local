import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tribody.public_progress import bind_turn, local_progress
from tribody.server import TriBodyApp


class ProgressTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.data = self.home / "data"
        self.thread = "a" * 36
        self.turn = "b" * 36
        env = patch.dict("os.environ", CODEX_HOME=str(self.home), CODEX_THREAD_ID=self.thread)
        env.start()
        self.addCleanup(env.stop)
        self.path = self.home / "sessions/2026/12/14" / f"rollout-test-{self.thread}.jsonl"
        self.path.parent.mkdir(parents=True)
        self.write({"type": "task_started", "turn_id": self.turn})

    def write(self, payload):
        with self.path.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"type":"event_msg", "timestamp":"2026-12-14T01:01:00Z",
                                "payload":payload}) + "\n")

    def note(self, text, turn=None, kind="AgentMessage", phase="commentary"):
        self.write({"type":"item_completed", "turn_id":turn or self.turn, "item":{
            "type":kind, "phase":phase, "id":text[:10],
            "content":[{"type":"Text", "text":text}]}})

    def test_public_only(self):
        self.assertFalse(bind_turn(self.data, "one"))
        self.assertTrue(bind_turn(self.data, "one", enable=True))
        self.assertFalse(bind_turn(self.data, "two"))
        self.note("other", "c"*36)
        self.note("private", kind="Reasoning")
        self.note("tool", kind="CommandExecution")
        self.note("answer", phase="final_answer")
        self.note("::browser-complete{}")
        self.assertEqual(local_progress(self.data, {"one"}), {})
        text = "<tag>\n" + "进度" * 300
        self.note(text)
        self.note(text)
        self.assertEqual([r["text"] for r in local_progress(self.data, {"one"})["one"]], [text])
        self.assertEqual(local_progress(self.data, {"two"}), {})
        self.path.unlink()
        self.assertEqual(local_progress(self.data, {"one"}), {})

    def test_local_only(self):
        app = TriBodyApp(self.data)
        task = app.store.create_task("test", owner="hub")
        self.assertTrue(bind_turn(self.data, task["task_id"], enable=True))
        self.note("visible")
        self.assertIn(task["task_id"], app.snapshot(local_client=True)["codex_progress"])
        self.assertNotIn("codex_progress", app.snapshot(local_client=False))
        self.assertNotIn("codex_progress", app.snapshot(force_demo=True, local_client=True))
