"""Practical upgrade tests: cost ledger, timeline quality, alerts, advice, automation.

All data lives in throw-away directories under ``.tmp-tests``. No real session,
log, transcript or configuration file is read, and no model or network is used.
"""

from __future__ import annotations

import json
import shutil
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from tribody.practical import (
    acknowledge_anomaly,
    build_cost_report,
    build_task_cost,
    derive_anomalies,
    derive_durations,
    first_acceptance,
    load_settings,
    recommend_dispatch,
    record_cost_event,
    run_auto_verification,
    save_settings,
)
from tribody.store import TriBodyStore

BASE = Path(__file__).resolve().parent.parent / ".tmp-tests"


class PracticalTestBase(unittest.TestCase):
    def setUp(self) -> None:
        BASE.mkdir(parents=True, exist_ok=True)
        self.data_dir = BASE / f"practical-{uuid.uuid4().hex[:10]}"
        self.data_dir.mkdir(parents=True, exist_ok=False)
        self.store = TriBodyStore(self.data_dir)

    def tearDown(self) -> None:
        shutil.rmtree(self.data_dir, ignore_errors=True)

    def task(self, **kwargs):
        defaults = dict(title="Task", owner="executor", project="demo")
        defaults.update(kwargs)
        return self.store.create_task(**defaults)


class SettingsTests(PracticalTestBase):
    def test_defaults_and_persistent_bounds(self) -> None:
        settings = load_settings(self.data_dir)
        self.assertEqual(settings["thresholds"]["idle_minutes"], 30)
        self.assertFalse(settings["automation"]["auto_accept"])
        out = save_settings(self.data_dir, {
            "thresholds": {"idle_minutes": 99999, "low_quota_pct": -3},
            "automation": {"auto_accept": True, "max_retries": 99},
        })
        self.assertEqual(out["thresholds"]["idle_minutes"], 1440)
        self.assertEqual(out["thresholds"]["low_quota_pct"], 0)
        self.assertTrue(out["automation"]["auto_accept"])
        self.assertEqual(out["automation"]["max_retries"], 10)
        self.assertEqual(load_settings(self.data_dir)["automation"]["max_retries"], 10)

    def test_invalid_file_falls_back_to_defaults(self) -> None:
        (self.data_dir / "settings.json").write_text("{broken", encoding="utf-8")
        self.assertEqual(load_settings(self.data_dir), load_settings(self.data_dir.parent / "missing"))


class ContextAlertTests(PracticalTestBase):
    def test_context_alert_uses_named_astra_model(self) -> None:
        context = {
            "available": True,
            "primary": "astra",
            "models": {
                "astra": {
                    "available": True,
                    "label": "Astra",
                    "context_pct": 92.0,
                    "context_estimated": True,
                },
                "v4": {
                    "available": True,
                    "label": "DeepSeek",
                    "context_pct": 20.0,
                },
            },
        }
        anomalies = derive_anomalies(
            [], {}, load_settings(self.data_dir), data_dir=self.data_dir, context=context
        )
        pressure = [a for a in anomalies if a["kind"] == "context_pressure"]
        self.assertEqual(len(pressure), 1)
        self.assertEqual(pressure[0]["model"], "astra")
        self.assertIn("Astra", pressure[0]["title"])
        self.assertIn("92", pressure[0]["reason_zh"])


class CostTests(PracticalTestBase):
    def test_cache_breakdown_and_fee_without_double_billing(self) -> None:
        task = self.task(initiator="codex", executor="dsh")
        record_cost_event(
            self.data_dir, task_id=task["task_id"], project="demo", role="executor",
            phase="develop", values={
                "input_tokens": 100, "cache_read_tokens": 40,
                "output_tokens": 30, "total_tokens": 130,
                "session_total_tokens": 9000,
            }, session_id="s-1", source="cli",
        )
        config = {"pricing": {"currency": "USD", "unit": "per_1m_tokens", "rates": {
            "executor": {"input": 1.0, "cache_read": 0.1, "output": 2.0},
        }}}
        cost = build_task_cost(task, [
            json.loads(line) for line in (self.data_dir / "cost-events.jsonl").read_text(encoding="utf-8").splitlines()
        ], config)
        self.assertEqual(cost["tokens"], {
            "input": 100, "cache_read": 40, "non_cached": 60, "output": 30, "total": 130,
        })
        # 60 non-cached * 1 + 40 cache * 0.1 + 30 output * 2, per million.
        self.assertAlmostEqual(cost["fee"]["amount"], (60 + 4 + 60) / 1_000_000, places=10)
        self.assertEqual(cost["session_cumulative_tokens"], 9000)
        self.assertEqual(cost["quality"], "measured")

    def test_fee_absent_without_configured_rate(self) -> None:
        task = self.task(initiator="antigravity", executor="dsh")
        record_cost_event(self.data_dir, task_id=task["task_id"], values={"total_tokens": 50})
        cost = build_cost_report(self.store.get_tasks(), self.data_dir, {})["by_task"][task["task_id"]]["cost"]
        self.assertFalse(cost["fee"]["available"])
        self.assertIsNone(cost["fee"]["amount"])
        self.assertEqual(cost["fee"]["reason"], "rate_not_configured")

    def test_fee_requires_currency_and_unit(self) -> None:
        task = self.task(initiator="codex", executor="dsh")
        record_cost_event(self.data_dir, task_id=task["task_id"], values={"total_tokens": 50})
        config = {"pricing": {"unit": "per_1m_tokens", "rates": {
            "executor": {"input": 1, "cache_read": 1, "output": 1},
        }}}
        cost = build_task_cost(task, [
            json.loads(line) for line in (self.data_dir / "cost-events.jsonl").read_text(encoding="utf-8").splitlines()
        ], config)
        self.assertFalse(cost["fee"]["available"])
        self.assertEqual(cost["fee"]["reason"], "currency_or_unit_missing")

    def test_snapshot_quota_delta_is_estimated_only(self) -> None:
        task = self.task()
        tid = task["task_id"]
        start = {"hub": {"remaining_pct": 80}, "advisor": {"remaining_pct": 60}}
        end = {"hub": {"remaining_pct": 72}, "advisor": {"remaining_pct": 55}}
        record_cost_event(self.data_dir, task_id=tid, kind="snapshot_start", run_id="R1", quotas=start, active_tasks=1)
        record_cost_event(self.data_dir, task_id=tid, kind="snapshot_end", run_id="R1", quotas=end, active_tasks=1)
        report = build_cost_report(self.store.get_tasks(), self.data_dir, {})["by_task"][tid]
        self.assertEqual(report["cost"]["quota"]["source"], "account_delta_estimated")
        self.assertFalse(report["cost"]["quota"]["exact"])
        self.assertEqual(report["cost"]["quota"]["delta_pct"], {"hub": 8.0, "advisor": 5.0})
        self.assertEqual(report["cost"]["tokens"]["total"], 0)
        self.assertEqual(report["cost"]["quality"], "unknown")

    def test_concurrent_snapshot_is_not_exclusive(self) -> None:
        task = self.task()
        tid = task["task_id"]
        record_cost_event(self.data_dir, task_id=tid, kind="snapshot_start", run_id="R2", quotas={"hub": {"remaining_pct": 80}}, active_tasks=2)
        record_cost_event(self.data_dir, task_id=tid, kind="snapshot_end", run_id="R2", quotas={"hub": {"remaining_pct": 70}}, active_tasks=2)
        quota = build_cost_report(self.store.get_tasks(), self.data_dir, {})["by_task"][tid]["cost"]["quota"]
        self.assertIn("exclusive_interval=false", quota["note"])

    def test_codex_session_delta_is_labelled_estimate_and_never_reset_guessed(self) -> None:
        task = self.task()
        tid = task["task_id"]
        record_cost_event(
            self.data_dir, task_id=tid, kind="snapshot_start", run_id="R1",
            active_tasks=1, codex_session={"session_cumulative_tokens": 1000, "cache_read_tokens": 100},
        )
        record_cost_event(
            self.data_dir, task_id=tid, kind="snapshot_end", run_id="R1",
            active_tasks=1, codex_session={"session_cumulative_tokens": 1300, "cache_read_tokens": 150},
        )
        cost = build_cost_report(self.store.get_tasks(), self.data_dir, {})["by_task"][tid]["cost"]
        self.assertEqual(cost["codex_session"]["source"], "codex_session_delta_estimated")
        self.assertFalse(cost["codex_session"]["exact"])
        self.assertEqual(cost["codex_session"]["delta_tokens"], 300)
        self.assertEqual(cost["codex_session"]["delta_cache_read_tokens"], 50)
        self.assertTrue(cost["codex_session"]["exclusive_interval"])

        # A reset/switch pair must stay unknown, not produce a negative or
        # fabricated task number.
        task2 = self.task()
        tid2 = task2["task_id"]
        record_cost_event(
            self.data_dir, task_id=tid2, kind="snapshot_start", run_id="R2",
            codex_session={"session_cumulative_tokens": 2000},
        )
        record_cost_event(
            self.data_dir, task_id=tid2, kind="snapshot_end", run_id="R2",
            codex_session={"session_cumulative_tokens": 500},
        )
        cost2 = build_cost_report(self.store.get_tasks(), self.data_dir, {})["by_task"][tid2]["cost"]
        self.assertFalse(cost2["codex_session"]["available"])


class TimelineTests(PracticalTestBase):
    def test_durations_use_only_real_public_events(self) -> None:
        task = self.task()
        tid = task["task_id"]
        self.store.append_task_event(tid, "dispatch", "调度开始", at="2026-01-01T00:00:00Z")
        self.store.append_task_event(tid, "executor_end", "执行结束", at="2026-01-01T00:10:00Z")
        self.store.append_task_event(tid, "review", "提交验收", at="2026-01-01T00:12:00Z")
        self.store.update_task(tid, status="done")
        current = next(t for t in self.store.get_tasks() if t["task_id"] == tid)
        current["events"][-1]["at"] = "2026-01-01T00:20:00Z"
        durations = derive_durations(current, now="2026-01-01T01:00:00Z")
        self.assertEqual(durations["exec_ms"], 600000)
        self.assertEqual(durations["wait_ms"], 600000)
        self.assertEqual(durations["quality"], "measured")
        self.assertTrue(durations["has_activity_evidence"])

    def test_missing_evidence_is_not_measured(self) -> None:
        task = self.task()
        durations = derive_durations(task, now="2026-01-01T01:00:00Z")
        self.assertEqual(durations["quality"], "unknown")
        self.assertIsNone(durations["exec_ms"])
        self.assertFalse(durations["has_activity_evidence"])

    def test_first_acceptance_returned_then_passed(self) -> None:
        task = self.task()
        self.store.append_task_event(task["task_id"], "review", "提交验收", at="2026-01-01T00:10:00Z")
        self.store.append_task_event(task["task_id"], "rework", "返工", at="2026-01-01T00:11:00Z")
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(first_acceptance(current)["result"], "returned")


class AnomalyTests(PracticalTestBase):
    def test_thresholds_and_ack_ignore(self) -> None:
        task = self.task(title="stuck", estimate_minutes=1)
        tid = task["task_id"]
        for i in range(2):
            self.store.append_task_event(tid, "executor_end", f"failed to run tests {i}", at=f"2026-01-01T00:0{i}:00Z")
        current = next(t for t in self.store.get_tasks() if t["task_id"] == tid)
        current["created_at"] = "2020-01-01T00:00:00Z"
        current["updated_at"] = "2020-01-01T00:00:00Z"
        current["rework_count"] = 2
        # Executing with a live dispatch: this is the only state where a silent
        # task counts as stalled (waiting for review never does).
        current["status"] = "in_progress"
        dispatches = [{"task_id": tid, "status": "active", "kind": "dispatch"}]
        settings = load_settings(self.data_dir)
        quota = {"hub": {"remaining_pct": 5}}
        anomalies = derive_anomalies([current], quota, settings, dispatches, data_dir=self.data_dir, now="2026-01-01T01:00:00Z")
        kinds = {a["kind"] for a in anomalies}
        self.assertTrue({"stalled", "repeat_failure", "rework", "overtime", "missing_receipt", "low_quota"} <= kinds)
        first = anomalies[0]
        acknowledge_anomaly(self.data_dir, first["id"], "ack")
        after = derive_anomalies([current], quota, settings, dispatches, data_dir=self.data_dir, now="2026-01-01T01:00:00Z")
        self.assertNotIn(first["id"], {a["id"] for a in after})
        ignore = after[0]
        acknowledge_anomaly(self.data_dir, ignore["id"], "ignore", minutes=30)
        hidden = derive_anomalies([current], quota, settings, dispatches, data_dir=self.data_dir, now="2026-01-01T01:10:00Z")
        self.assertNotIn(ignore["id"], {a["id"] for a in hidden})

    def test_waiting_for_review_is_not_an_anomaly(self) -> None:
        """A task parked in review/blocked/done is normal, not 'no progress'."""
        task = self.task(title="waiting for acceptance", estimate_minutes=1)
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        current["created_at"] = "2020-01-01T00:00:00Z"
        current["updated_at"] = "2020-01-01T00:00:00Z"
        settings = load_settings(self.data_dir)
        quota = {"hub": {"remaining_pct": 80}}
        for status in ("review", "blocked", "done"):
            current["status"] = status
            kinds = {
                a["kind"]
                for a in derive_anomalies([current], quota, settings, [], data_dir=self.data_dir, now="2026-01-01T01:00:00Z")
            }
            self.assertNotIn("stalled", kinds, status)
            self.assertNotIn("overtime", kinds, status)

    def test_quiet_executor_without_live_dispatch_is_not_stalled(self) -> None:
        task = self.task(title="idle but not running", estimate_minutes=1)
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        current["created_at"] = "2020-01-01T00:00:00Z"
        current["updated_at"] = "2020-01-01T00:00:00Z"
        current["status"] = "in_progress"
        settings = load_settings(self.data_dir)
        kinds = {
            a["kind"]
            for a in derive_anomalies([current], {"hub": {"remaining_pct": 80}}, settings, [], data_dir=self.data_dir, now="2026-01-01T01:00:00Z")
        }
        self.assertNotIn("stalled", kinds)


class RecommendationTests(PracticalTestBase):
    def test_small_low_risk_prefers_codex_direct_edit(self) -> None:
        advice = recommend_dispatch(
            {"title": "typo", "track": "track0", "files": 1, "risk": "low"},
            {}, load_settings(self.data_dir),
        )["recommendation"]
        self.assertEqual(advice["source"], "codex-direct-edit")
        self.assertEqual(advice["executor"], "codex")
        self.assertFalse(advice["wait"])
        self.assertEqual(advice["comparison"]["available"], False)
        self.assertFalse(advice["starts_external_client"])

    def test_high_risk_large_goes_to_dsh_and_low_quota_waits(self) -> None:
        quotas = {"hub": {"remaining_pct": 5}, "advisor": {"remaining_pct": 5}}
        advice = recommend_dispatch(
            {"title": "database migration", "track": "track2", "files": 20, "risk": "high"},
            quotas, load_settings(self.data_dir),
        )["recommendation"]
        self.assertEqual(advice["executor"], "dsh")
        self.assertTrue(advice["wait"])
        self.assertEqual(advice["risk"], "high")

    def test_comparison_requires_three_samples_per_source(self) -> None:
        reports = [
            {"initiator": "codex", "durations": {"quality": "measured", "total_ms": 1000}},
            {"initiator": "codex", "durations": {"quality": "measured", "total_ms": 2000}},
            {"initiator": "codex", "durations": {"quality": "measured", "total_ms": 3000}},
            {"initiator": "antigravity", "durations": {"quality": "measured", "total_ms": 900}},
            {"initiator": "antigravity", "durations": {"quality": "measured", "total_ms": 800}},
        ]
        advice = recommend_dispatch({"title": "x", "track": "track1", "files": 5}, {}, load_settings(self.data_dir), reports)
        self.assertFalse(advice["recommendation"]["comparison"]["available"])
        # A populated history must not overwrite the recommended source.
        self.assertEqual(advice["recommendation"]["source"], "antigravity")


class AutomationTests(PracticalTestBase):
    def _eligible(self) -> dict:
        workspace = self.data_dir / "workspace"
        workspace.mkdir()
        (workspace / "ok.txt").write_text("ok", encoding="utf-8")
        task = self.task(checks=["python -m unittest discover -s tests"], workspace=str(workspace))
        self.store.append_task_event(task["task_id"], "executor_end", "执行结束", at="2026-01-01T00:10:00Z")
        self.store.update_task(task["task_id"], status="review", stage="review", progress=88)
        save_settings(self.data_dir, {"automation": {"auto_accept": True, "auto_rework": True, "max_retries": 1}})
        return task

    def test_disabled_changes_nothing(self) -> None:
        task = self.task()
        before = json.dumps(self.store.get_tasks(), sort_keys=True)
        out = run_auto_verification(self.store)
        self.assertFalse(out["enabled"])
        self.assertEqual(before, json.dumps(self.store.get_tasks(), sort_keys=True))

    def test_pass_is_idempotent_and_not_a_supervisor_review(self) -> None:
        task = self._eligible()
        calls = {"n": 0}

        def fake_verify(path):
            calls["n"] += 1
            return {"verdict": "PASS", "clean_tree_after": True, "results": [{"ok": True}]}

        with patch("tribody.verify.verify_receipt", side_effect=fake_verify):
            first = run_auto_verification(self.store)
            second = run_auto_verification(self.store)
        self.assertEqual(first["changed"], 1)
        self.assertEqual(second["changed"], 0)
        self.assertEqual(calls["n"], 1)
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(current["status"], "done")
        self.assertEqual(current["auto_accept"]["status"], "passed")
        self.assertTrue(current["auto_accept"]["not_supervisor_review"])
        self.assertIsNone(current.get("supervisor_review", {}).get("evidence"))

    def test_failure_returns_bounded_rework(self) -> None:
        task = self._eligible()
        with patch("tribody.verify.verify_receipt", return_value={"verdict": "FAIL", "results": [{"ok": False}]}):
            out = run_auto_verification(self.store)
        self.assertEqual(out["changed"], 1)
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(current["status"], "in_progress")
        self.assertEqual(current["rework_count"], 1)
        self.assertEqual(current["auto_accept"]["status"], "rework_requested")

    def test_failed_attempt_without_rework_is_idempotent(self) -> None:
        task = self._eligible()
        save_settings(self.data_dir, {"automation": {"auto_accept": True, "auto_rework": False, "max_retries": 1}})
        calls = {"n": 0}

        def fake_verify(path):
            calls["n"] += 1
            return {"verdict": "FAIL", "results": [{"ok": False}]}

        with patch("tribody.verify.verify_receipt", side_effect=fake_verify):
            first = run_auto_verification(self.store)
            second = run_auto_verification(self.store)
        self.assertEqual(first["changed"], 1)
        self.assertEqual(second["changed"], 0)
        self.assertEqual(calls["n"], 1)
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(current["status"], "review")
        self.assertEqual(current["auto_accept"]["status"], "failed")

    def test_review_task_without_checks_is_closed_unverified(self) -> None:
        task = self.task()
        self.store.update_task(task["task_id"], status="review", stage="review", progress=88)
        save_settings(self.data_dir, {"automation": {"auto_accept": True}})

        out = run_auto_verification(self.store)

        self.assertEqual(out["changed"], 1)
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(current["status"], "done")
        self.assertEqual(current["auto_accept"]["status"], "unverified")
        self.assertTrue(current["auto_accept"]["not_supervisor_review"])
        self.assertEqual(out["results"][0]["status"], "unverified")
        self.assertEqual(run_auto_verification(self.store)["changed"], 0)

    def test_general_category_without_acceptance_plan_is_closed_unverified(self) -> None:
        task = self.task(category="general")
        self.store.update_task(task["task_id"], status="review", stage="review", progress=88)
        save_settings(self.data_dir, {"automation": {"auto_accept": True}})

        out = run_auto_verification(self.store)

        self.assertEqual(out["changed"], 1)
        current = next(t for t in self.store.get_tasks() if t["task_id"] == task["task_id"])
        self.assertEqual(current["status"], "done")
        self.assertEqual(current["auto_accept"]["status"], "unverified")
        self.assertEqual(out["results"][0]["status"], "unverified")


if __name__ == "__main__":
    unittest.main()
