"""Isolated executor tests: reused tasks must switch to executing for real runs.

The executor here is a local Python stand-in that snapshots tasks.json while the
"run" is in progress.  Nothing is dispatched to a model or a live service.
"""

from __future__ import annotations

import json
import shutil
import sys
import unittest
import uuid
from pathlib import Path

from tribody.config import save_config
from tribody.executor import dispatch_to_executor
from tribody.store import TriBodyStore
from tribody.task_scope import task_progress

SNAPSHOT_SCRIPT = """
import json
import sys

task_id, tasks_path, snapshot_path = sys.argv[1], sys.argv[2], sys.argv[3]
with open(tasks_path, encoding="utf-8") as fh:
    tasks = json.load(fh)
task = next(item for item in tasks if item.get("task_id") == task_id)
with open(snapshot_path, "w", encoding="utf-8") as fh:
    json.dump(task, fh, ensure_ascii=False)
print("simulated dsh completed")
"""


class ExecutorReworkTests(unittest.TestCase):
    def setUp(self) -> None:
        # A plain mkdir under the workspace inherits its ACL; tempfile's
        # private DACL can be unreadable inside the local sandbox.
        base = Path(__file__).resolve().parent.parent / ".tmp-tests"
        self.data_dir = base / f"rework-{uuid.uuid4().hex[:8]}"
        self.data_dir.mkdir(parents=True, exist_ok=False)
        self.store = TriBodyStore(self.data_dir)
        self.tasks_path = self.data_dir / "tasks.json"

    def tearDown(self) -> None:
        shutil.rmtree(self.data_dir, ignore_errors=True)

    def _configure(self, snapshot_path: Path) -> None:
        save_config(self.data_dir, {
            "executors": {
                "dsh": {
                    "command": [
                        sys.executable,
                        "-c",
                        SNAPSHOT_SCRIPT,
                        "{prompt}",
                        str(self.tasks_path),
                        str(snapshot_path),
                    ],
                    "timeout_seconds": 30,
                    "max_log_bytes": 4096,
                }
            },
        })

    def _run(self, task_id: str, initiator: str | None, snapshot_path: Path):
        self._configure(snapshot_path)
        return dispatch_to_executor(
            self.store,
            "dsh",
            task_id,
            workspace=self.data_dir,
            execute=True,
            wait=True,
            task_id=task_id,
            initiator=initiator,
        )

    def _task(self, task_id: str) -> dict:
        return next(t for t in self.store.get_tasks() if t["task_id"] == task_id)

    def test_review_task_turns_orange_and_executes_for_both_sources(self) -> None:
        for initiator, canonical in (("codex", "codex"), ("antigravity", "antigravity")):
            with self.subTest(initiator=initiator):
                task = self.store.create_task(
                    f"{canonical} review task",
                    owner="executor",
                    status="review",
                    stage="review",
                    progress=88,
                    initiator=initiator,
                    executor="dsh",
                )
                snapshot_path = self.data_dir / f"during-{initiator}.json"
                result = self._run(task["task_id"], initiator, snapshot_path)
                self.assertTrue(result["ok"])
                self.assertEqual(result["initiator"], canonical)

                during = json.loads(snapshot_path.read_text(encoding="utf-8"))
                self.assertEqual(during["status"], "in_progress")
                self.assertEqual(during["stage"], "execute")
                self.assertEqual(during["owner"], "executor")
                self.assertEqual(during["progress"], 50)
                self.assertEqual(during["rework_count"], 1)
                self.assertEqual(during["initiator"], canonical)
                self.assertEqual(during["executor"], "dsh")
                during_progress = task_progress(during)
                self.assertEqual(during_progress["phase"], "rework")
                self.assertTrue(during_progress["is_rework"])
                self.assertEqual(during_progress["pct"], 50)

                final = self._task(task["task_id"])
                self.assertEqual(final["status"], "review")
                self.assertEqual(final["stage"], "review")
                self.assertEqual(final["rework_count"], 1)
                self.assertEqual(task_progress(final)["pct"], 88)
                self.assertEqual(task_progress(final)["phase"], "review")
                self.assertEqual(final["supervisor_review"]["status"], "pending")
                self.assertFalse(final["supervisor_review"].get("evidence"))
                rework_events = [
                    event for event in final["events"] if event.get("kind") == "rework"
                ]
                self.assertEqual(len(rework_events), 1)

                dispatches = [
                    item for item in self.store.get_dispatches(limit=20)
                    if item.get("task_id") == task["task_id"]
                ]
                self.assertTrue(dispatches)
                self.assertTrue(all(item.get("initiator") == canonical for item in dispatches))

    def test_blocked_rework_and_fresh_intake_both_transition(self) -> None:
        blocked = self.store.create_task(
            "blocked rework",
            owner="executor",
            status="blocked",
            stage="execute",
            progress=40,
            initiator="antigravity",
            executor="dsh",
        )
        self._run(blocked["task_id"], "antigravity", self.data_dir / "during-blocked.json")
        after_blocked = self._task(blocked["task_id"])
        self.assertEqual(after_blocked["rework_count"], 1)
        self.assertEqual(after_blocked["status"], "review")
        self.assertEqual(task_progress(after_blocked)["pct"], 88)

        intake = self.store.create_task(
            "fresh intake work order",
            owner="executor",
            status="in_progress",
            stage="intake",
            progress=5,
            initiator="codex",
            executor="dsh",
        )
        snapshot_path = self.data_dir / "during-intake.json"
        result = self._run(intake["task_id"], "codex", snapshot_path)
        self.assertTrue(result["ok"])
        during = json.loads(snapshot_path.read_text(encoding="utf-8"))
        self.assertEqual(during["status"], "in_progress")
        self.assertEqual(during["stage"], "execute")
        self.assertEqual(during["owner"], "executor")
        self.assertEqual(during["progress"], 40)
        self.assertEqual(during["rework_count"], 0)
        intake_progress = task_progress(during)
        self.assertEqual(intake_progress["phase"], "develop")
        self.assertFalse(intake_progress["is_rework"])
        self.assertEqual(intake_progress["pct"], 40)

        final = self._task(intake["task_id"])
        self.assertEqual(final["status"], "review")
        self.assertEqual(final["rework_count"], 0)
        self.assertEqual(task_progress(final)["pct"], 88)
        self.assertFalse(
            any(event.get("kind") == "rework" for event in final["events"])
        )

    def test_dry_run_does_not_touch_reused_review_task(self) -> None:
        task = self.store.create_task(
            "dry run review",
            owner="executor",
            status="review",
            stage="review",
            progress=88,
            initiator="codex",
            executor="dsh",
        )
        before = self._task(task["task_id"])
        self._configure(self.data_dir / "during-dry-run.json")
        result = dispatch_to_executor(
            self.store,
            "dsh",
            "dry only",
            workspace=self.data_dir,
            execute=False,
            task_id=task["task_id"],
            initiator="codex",
        )
        self.assertTrue(result["dry_run"])
        self.assertEqual(self._task(task["task_id"]), before)
        self.assertEqual(before["rework_count"], 0)

    def test_other_source_task_is_not_mutated(self) -> None:
        codex_task = self.store.create_task(
            "codex review",
            owner="executor",
            status="review",
            stage="review",
            progress=88,
            initiator="codex",
            executor="dsh",
        )
        neon_task = self.store.create_task(
            "neon review",
            owner="executor",
            status="review",
            stage="review",
            progress=88,
            initiator="antigravity",
            executor="dsh",
        )
        neon_before = self._task(neon_task["task_id"])
        self._run(codex_task["task_id"], "codex", self.data_dir / "during-isolation.json")
        self.assertEqual(self._task(neon_task["task_id"]), neon_before)
        self.assertEqual(self._task(codex_task["task_id"])["initiator"], "codex")


if __name__ == "__main__":
    unittest.main()
