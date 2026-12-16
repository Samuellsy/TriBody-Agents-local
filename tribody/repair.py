"""Bounded autonomous repair decisions.

Auto-repair only hands sanitized failure evidence back to the *same* DSH task.
It never changes executor, never guesses a root cause, and stops on repeated
fingerprints, no progress, budget pressure, or an explicit limit.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from .acceptance import load_supervision, utc_now
from .config import _atomic_write_json
from .practical import load_settings

KINDS = (
    "autonomous_repair", "program_failure", "hub_return",
    "user_append", "user_return", "unknown",
)


def _safe_text(value: Any, limit: int = 160) -> str:
    return " ".join(str(value or "").replace("\r", " ").replace("\n", " ").split())[:limit]


def _nonneg_int(value: Any) -> int | None:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def _quota_low(quotas: dict[str, Any] | None, threshold: float) -> list[str]:
    out: list[str] = []
    for role in ("hub", "advisor", "executor"):
        entry = (quotas or {}).get(role)
        if not isinstance(entry, dict):
            continue
        try:
            pct = float(entry.get("remaining_pct"))
        except (TypeError, ValueError):
            continue
        if pct < threshold:
            out.append(f"{role}_quota_low")
    return out


def failure_fingerprint(acceptance: dict[str, Any]) -> str:
    evidence = acceptance.get("evidence") if isinstance(acceptance.get("evidence"), dict) else acceptance
    checks = evidence.get("checks") if isinstance(evidence.get("checks"), list) else []
    parts = []
    for check in checks:
        if not isinstance(check, dict):
            continue
        if check.get("ok"):
            continue
        parts.append("|".join([
            _safe_text(check.get("label"), 80),
            str(check.get("exit_code")),
            str(check.get("output_sha256") or ""),
        ]))
    if not parts:
        parts = [_safe_text(evidence.get("reason") or acceptance.get("reason") or "failed", 120)]
    return hashlib.sha256("\n".join(sorted(parts)).encode("utf-8")).hexdigest()[:16]


def classify_origin(trigger: str) -> str:
    value = str(trigger or "").strip().lower()
    if value in ("auto", "autonomous", "repair"):
        return "autonomous_repair"
    if value in ("hub", "review", "supervisor"):
        return "hub_return"
    if value in ("user_append", "append"):
        return "user_append"
    if value in ("user", "user_return", "return"):
        return "user_return"
    return "unknown"


def decide_repair(
    task: dict[str, Any],
    acceptance: dict[str, Any],
    settings: dict[str, Any] | None = None,
    config: dict[str, Any] | None = None,
    quotas: dict[str, Any] | None = None,
    *,
    trigger: str = "auto",
    executor_name: str | None = None,
) -> dict[str, Any]:
    settings = settings or load_settings(Path(task.get("_data_dir") or "."))
    automation = settings.get("automation") if isinstance(settings.get("automation"), dict) else {}
    supervision = (config or {}).get("supervision") if isinstance((config or {}).get("supervision"), dict) else {}
    repair_cfg = supervision.get("automation") if isinstance(supervision.get("automation"), dict) else {}
    merged = {
        "auto_repair": bool(automation.get("auto_repair", repair_cfg.get("auto_repair", False))),
        "max_repairs": _nonneg_int(repair_cfg.get("max_repairs")) if repair_cfg.get("max_repairs") is not None else 2,
        "max_repeat_fingerprint": _nonneg_int(repair_cfg.get("max_repeat_fingerprint")) or 2,
        "repair_budget_tokens": _nonneg_int(repair_cfg.get("repair_budget_tokens")) or 200000,
        "repair_requires_checks": bool(repair_cfg.get("repair_requires_checks", True)),
        "low_quota_pct": float(repair_cfg.get("low_quota_pct", 15)),
    }
    state = task.get("repair") if isinstance(task.get("repair"), dict) else {}
    attempts = _nonneg_int(state.get("attempts")) or _nonneg_int(task.get("repair_count")) or 0
    fingerprint = failure_fingerprint(acceptance)
    same = fingerprint == state.get("last_fingerprint")
    repeated = (int(state.get("repeated") or 0) + 1) if same else 1
    blockers: list[str] = []

    if not merged["auto_repair"]:
        blockers.append("auto_repair_disabled")
    if str(acceptance.get("status") or "") != "failed":
        blockers.append("acceptance_not_failed")
    if attempts >= int(merged["max_repairs"]):
        blockers.append("max_repairs_reached")
    if repeated >= int(merged["max_repeat_fingerprint"]):
        blockers.append("repeat_failure_fingerprint")
    if merged["repair_requires_checks"] and not acceptance.get("ran"):
        blockers.append("no_verification_evidence")
    if executor_name and task.get("executor") and str(executor_name) != str(task.get("executor")):
        blockers.append("executor_mismatch")
    blockers.extend(_quota_low(quotas, merged["low_quota_pct"]))
    used_tokens = _nonneg_int(task.get("repair_tokens_used")) or 0
    if used_tokens >= int(merged["repair_budget_tokens"]):
        blockers.append("repair_budget_exceeded")

    last_checks = state.get("last_check_counts") if isinstance(state.get("last_check_counts"), dict) else {}
    current = {
        "passed": int(acceptance.get("passed") or 0),
        "failed": int(acceptance.get("failed") or 0),
    }
    if last_checks:
        previous_passed = int(last_checks.get("passed") or 0)
        previous_failed = int(last_checks.get("failed") or 0)
        if current["passed"] <= previous_passed and current["failed"] >= previous_failed and same:
            blockers.append("no_progress")

    kind = classify_origin(trigger)
    if kind == "autonomous_repair" and blockers:
        kind = "program_failure"
    if not blockers and kind == "unknown":
        kind = "unknown"
    allowed = not blockers
    reason = "allowed" if allowed else blockers[0]
    return {
        "allowed": allowed,
        "kind": kind,
        "reason": reason,
        "blockers": blockers,
        "fingerprint": fingerprint,
        "repeated": repeated,
        "attempts": attempts,
        "next_attempt": attempts + 1,
        "max_repairs": int(merged["max_repairs"]),
        "checked_at": utc_now(),
        "not_supervisor_review": True,
    }


def repair_brief(task: dict[str, Any], acceptance: dict[str, Any], decision: dict[str, Any]) -> str:
    evidence = acceptance.get("evidence") if isinstance(acceptance.get("evidence"), dict) else {}
    checks = evidence.get("checks") if isinstance(evidence.get("checks"), list) else []
    lines = [
        f"自动修复请求 · {task.get('task_id', '')}",
        "",
        "这是程序验收失败后的同任务修复，不是新的派单，也不是顾问评审。",
        f"失败指纹：{decision.get('fingerprint')}；第 {decision.get('next_attempt')} 次，上限 {decision.get('max_repairs')}。",
        "",
        "失败证据（已脱敏，不含日志原文与私密路径）：",
    ]
    for check in checks:
        if not isinstance(check, dict) or check.get("ok"):
            continue
        lines.append(
            f"- {_safe_text(check.get('label'), 100)} | exit={check.get('exit_code')} "
            f"| {_safe_text(check.get('summary'), 160)}"
        )
    if len(lines) == 6:
        lines.append(f"- {_safe_text(evidence.get('reason') or acceptance.get('reason') or '验收失败', 160)}")
    lines.extend([
        "",
        "要求：只修当前任务的失败点；补测试或证据；不要更换执行者；不要动全局规则和真实任务数据。",
        "完成后重新跑同一套验收。",
    ])
    return "\n".join(lines)


def record_repair_decision(store: Any, task_id: str, decision: dict[str, Any], *, started: bool = False) -> dict[str, Any] | None:
    tasks = store.get_tasks()
    for task in tasks:
        if task.get("task_id") != task_id:
            continue
        state = task.get("repair") if isinstance(task.get("repair"), dict) else {}
        attempts = int(state.get("attempts") or 0)
        if started:
            attempts += 1
        task["repair"] = {
            **state,
            "kind": decision.get("kind"),
            "attempts": attempts,
            "last_fingerprint": decision.get("fingerprint"),
            "repeated": decision.get("repeated"),
            "last_check_counts": {
                "passed": int(decision.get("passed") or 0),
                "failed": int(decision.get("failed") or 0),
            },
            "blocked": bool(decision.get("blockers")),
            "blockers": list(decision.get("blockers") or []),
            "updated_at": utc_now(),
        }
        task["repair_count"] = attempts
        task["updated_at"] = utc_now()
        _atomic_write_json(store.tasks_path, tasks)
        return task
    return None


def record_repair_started(store: Any, task: dict[str, Any], acceptance: dict[str, Any], decision: dict[str, Any]) -> None:
    """Persist one actual hand-back; caller must have verified same executor."""
    decision = {**decision, "passed": acceptance.get("passed"), "failed": acceptance.get("failed")}
    record_repair_decision(store, str(task.get("task_id") or ""), decision, started=True)
    store.append_task_event(
        str(task.get("task_id") or ""),
        "rework",
        f"自动修复 · 失败证据交回同一执行者（第 {decision.get('next_attempt')} 次）",
    )


def record_repair_blocked(store: Any, task: dict[str, Any], acceptance: dict[str, Any], decision: dict[str, Any]) -> None:
    decision = {**decision, "passed": acceptance.get("passed"), "failed": acceptance.get("failed")}
    record_repair_decision(store, str(task.get("task_id") or ""), decision, started=False)
    reason = decision.get("reason") or "blocked"
    store.append_task_event(
        str(task.get("task_id") or ""),
        "report",
        f"自动修复已阻止 · {reason}",
    )
