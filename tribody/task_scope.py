"""Task-scoped role overlay for direct dispatches into the DSH executor.

The daily role mapping stays in ``data/config.json``.  This module only derives a
temporary *view* for dispatches that explicitly carry an initiator and target the
DSH executor.  Nothing here writes configuration.

Two dispatch sources are supported and deliberately isolated per task:

* ``codex``       -> Hub Astra, Executor DeepSeek, Supervisors Carbon + Opus
* ``antigravity`` -> Hub Neon,  Executor DeepSeek, Supervisors Astra + Opus
* ``neon`` is an accepted alias for ``antigravity``.

Supervisor *assignment* is not a review.  A task can only be shown as reviewed
when an explicit evidence payload was recorded; executor self-verification and
receipt hashes never count as a supervisor sign-off.
"""

from __future__ import annotations

import copy
from typing import Any

DIRECT_EXECUTOR = "dsh"
DIRECT_INITIATOR = "codex"  # Backwards-compatible default used by older imports.
INITIATOR_ALIASES = {"codex": "codex", "antigravity": "antigravity", "neon": "antigravity"}
SUPPORTED_INITIATORS = ("codex", "antigravity")
DIRECT_ACTIVE_STATUSES = ("in_progress", "review")
SUPERVISORS = ("Opus", "Carbon")  # Backwards-compatible default (Codex source).

# Stage bands from the public delivery protocol.  They are estimates derived
# from the task's real stage/status, never from wall-clock time.
PHASE_BANDS = {
    "intake": (5, 5),
    "plan": (15, 15),
    "develop": (30, 65),
    "selftest": (65, 85),
    "review": (85, 99),
    "done": (100, 100),
}
PHASE_LABELS = {
    "intake": ("接单", "Intake"),
    "plan": ("分析", "Analysis"),
    "develop": ("开发", "Build"),
    "selftest": ("自测", "Self-test"),
    "review": ("待验收", "Review"),
    "done": ("完成", "Done"),
    "rework": ("返工", "Rework"),
    "blocked": ("受阻", "Blocked"),
    "idle": ("空闲", "Idle"),
}

SOURCE_SPECS = {
    "codex": {
        "hub_provider": "Astra",
        "supervisors": ("Carbon", "Opus"),
        "origin_zh": "Codex 直派",
        "origin_en": "Codex direct",
        # Hub quota is per role, not per model: whichever model a dispatch
        # uses, the hub's own remaining balance stays visible.
        "hub_quota_applicable": True,
        "hub_quota_note_zh": "Hub 额度独立；本次直派使用 Astra",
        "hub_quota_note_en": "Hub quota is independent; this dispatch uses Astra",
        "advisor_quota_note_zh": "仅 Opus 配额；Carbon 未接入额度",
        "advisor_quota_note_en": "Opus quota only; Carbon quota is not connected",
    },
    "antigravity": {
        "hub_provider": "Neon",
        "supervisors": ("Astra", "Opus"),
        "origin_zh": "Antigravity 派单",
        "origin_en": "Antigravity dispatch",
        "hub_quota_applicable": True,
        "hub_quota_note_zh": "Neon 中枢额度来自现有采集",
        "hub_quota_note_en": "Neon hub quota comes from the existing collector",
        "advisor_quota_note_zh": "仅 Opus 配额；Astra 未接入额度",
        "advisor_quota_note_en": "Opus quota only; Astra quota is not connected",
    },
}


def normalize_initiator(value: Any) -> str | None:
    """Return the canonical initiator id, accepting the documented Neon alias."""
    text = str(value or "").strip().lower()
    return INITIATOR_ALIASES.get(text)


def is_direct_initiator(value: Any) -> bool:
    return normalize_initiator(value) is not None


def is_direct_task(task: dict[str, Any]) -> bool:
    """True only for a task explicitly created by a direct dispatch into DSH."""
    return (
        normalize_initiator(task.get("initiator")) is not None
        and str(task.get("executor") or "").strip().lower() == DIRECT_EXECUTOR
    )


def supervisors_for(initiator: Any) -> tuple[str, ...]:
    canonical = normalize_initiator(initiator) or "codex"
    return tuple(SOURCE_SPECS[canonical]["supervisors"])


def scope_roles(initiator: Any) -> dict[str, dict[str, Any]]:
    """Build display-only role labels for one dispatch source."""
    canonical = normalize_initiator(initiator) or "codex"
    spec = SOURCE_SPECS[canonical]
    return {
        "hub": {
            "name": "Hub",
            "provider": spec["hub_provider"],
            "role_en": "Hub",
            "role_zh": "中枢",
            "quota_applicable": bool(spec["hub_quota_applicable"]),
            "quota_owner": spec["hub_provider"],
            "quota_note_en": spec["hub_quota_note_en"],
            "quota_note_zh": spec["hub_quota_note_zh"],
        },
        "executor": {
            "name": "Executor",
            "provider": "DeepSeek",
            "role_en": "Executor",
            "role_zh": "执行",
            # Every direct DSH run takes the same key-pool route, so its
            # balance is the executor's quota regardless of who dispatched.
            "quota_applicable": True,
            "quota_owner": "DeepSeek",
            "quota_note_en": "DeepSeek quota comes from the key-pool balance",
            "quota_note_zh": "DeepSeek 额度来自 key pool 余额",
        },
        "advisor": {
            "name": "Supervisors",
            "provider": " + ".join(spec["supervisors"]),
            "role_en": "Supervisors",
            "role_zh": "监工组",
            "quota_applicable": True,
            "quota_owner": "Opus",
            "quota_note_en": spec["advisor_quota_note_en"],
            "quota_note_zh": spec["advisor_quota_note_zh"],
        },
    }


def supervisor_review(task: dict[str, Any]) -> dict[str, Any]:
    """Return the supervisor review state without inventing an approval.

    A reviewed state is only possible when an explicit evidence payload exists.
    Receipt verification is executor self-verification and is intentionally not
    treated as a supervisor sign-off.
    """
    raw = task.get("supervisor_review")
    reviewers = list(supervisors_for(task.get("initiator")))
    if isinstance(raw, dict):
        raw_reviewers = raw.get("reviewers")
        if isinstance(raw_reviewers, list) and raw_reviewers:
            reviewers = [str(item) for item in raw_reviewers]
        if raw.get("status") == "reviewed" and raw.get("evidence"):
            return {
                "status": "reviewed",
                "reviewed": True,
                "reviewers": reviewers,
                "evidence": raw.get("evidence"),
                "reviewed_at": raw.get("reviewed_at"),
            }
    return {
        "status": "pending",
        "reviewed": False,
        "reviewers": reviewers,
        "evidence": None,
    }


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, int(value)))


def _safe_text(value: Any, limit: int = 120) -> str:
    text = " ".join(str(value or "").replace("\r", " ").replace("\n", " ").split())
    return text[:limit]


def _event_text(event: dict[str, Any]) -> tuple[str, str]:
    """Map a task event to a public phase + concise text.

    Raw logs, prompts and arbitrary private notes are deliberately not copied.
    Only explicit public stage reports keep their (length-bounded) conclusion.
    """
    kind = str(event.get("kind") or "").strip().lower()
    detail = str(event.get("detail") or "")
    text = _safe_text(event.get("text"))
    if kind == "created" or detail.startswith("Created on"):
        return "intake", "接单 · 任务已创建"
    if kind == "dispatch" or detail.startswith("Dispatch started") or detail.startswith("Dispatched"):
        return "develop", text or "调度开始 · 任务进入执行"
    if kind == "executor_end" or detail.startswith("Executor finished"):
        return "review", text or "执行结束 · 等待验收"
    if kind == "review" or detail.startswith("Moved to verification review"):
        return "review", text or "提交验收 · 等待监工验收"
    if kind == "rework" or detail.startswith("Rework round"):
        return "rework", text or "返工 · 回到开发修改"
    if kind == "done" or detail.startswith("Marked done"):
        return "done", text or "验收完成 · 任务关闭"
    if kind == "report":
        return "selftest", text or "阶段上报"
    return "develop", "任务更新"


def public_timeline(task: dict[str, Any], limit: int | None = None) -> list[dict[str, Any]]:
    events = task.get("events")
    rows: list[dict[str, Any]] = []
    if isinstance(events, list):
        for event in events[-40:]:
            if not isinstance(event, dict):
                continue
            phase, text = _event_text(event)
            rows.append({
                "at": event.get("at"),
                "phase": phase,
                "text": text,
            })
    if limit is not None and limit > 0:
        return rows[-limit:]
    return rows


def task_progress(task: dict[str, Any]) -> dict[str, Any]:
    """Derive a public progress view from real task state only.

    Bands: intake 5, analysis 15, development 30-65, self-test 65-85, review
    85-99, and 100 only when the task is actually completed.  A rework task is
    orange and may fall back to the development band.
    """
    status = str(task.get("status") or "in_progress")
    stage = str(task.get("stage") or "")
    raw = task.get("progress")
    try:
        raw_pct = int(raw) if raw is not None else 35
    except (TypeError, ValueError):
        raw_pct = 35
    raw_pct = _clamp(raw_pct, 0, 100)
    rework = bool(int(task.get("rework_count") or 0))
    timeline = public_timeline(task)
    if status == "done" or stage == "done":
        phase, pct = "done", 100
    elif status == "blocked":
        phase, pct = "blocked", raw_pct
    elif status == "review" or stage == "review":
        phase, pct = "review", _clamp(max(raw_pct, 88), 85, 99)
    elif stage == "intake":
        phase, pct = "intake", 5
    elif stage == "plan":
        phase, pct = "plan", 15
    elif rework:
        phase, pct = "rework", _clamp(raw_pct, 30, 65)
    elif raw_pct >= 65:
        phase, pct = "selftest", _clamp(raw_pct, 65, 85)
    else:
        phase, pct = "develop", _clamp(raw_pct, 30, 65)

    zh, en = PHASE_LABELS[phase]
    label_zh = f"{zh} {pct}%"
    label_en = f"{en} {pct}%"
    summary_zh = f"{label_zh} · {timeline[-1]['text'] if timeline else '等待进展上报'}"
    return {
        "task_id": task.get("task_id"),
        "title": task.get("title", ""),
        "initiator": normalize_initiator(task.get("initiator")),
        "executor": DIRECT_EXECUTOR,
        "status": status,
        "stage": stage,
        "rework_count": int(task.get("rework_count") or 0),
        "phase": phase,
        "phase_zh": zh,
        "phase_en": en,
        "pct": pct,
        "is_rework": phase == "rework",
        "is_idle": False,
        "label_zh": label_zh,
        "label_en": label_en,
        "summary_zh": _safe_text(summary_zh, 160),
        "summary_en": _safe_text(f"{label_en} · {timeline[-1]['text'] if timeline else 'waiting for a stage report'}", 160),
        "timeline": timeline,
        "last_3": timeline[-3:],
        "updated_at": task.get("updated_at"),
    }


def _task_order(task: dict[str, Any]) -> tuple[int, str, str, str]:
    # "Most recent executing" first; review tasks are the fallback.
    running = 1 if task.get("status") == "in_progress" else 0
    return (
        running,
        str(task.get("updated_at") or ""),
        str(task.get("created_at") or ""),
        str(task.get("task_id") or ""),
    )


def _active_tasks(tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    active = [
        task
        for task in tasks
        if isinstance(task, dict)
        and is_direct_task(task)
        and task.get("status") in DIRECT_ACTIVE_STATUSES
    ]
    return sorted(active, key=_task_order, reverse=True)


def _scope_card(task: dict[str, Any]) -> dict[str, Any]:
    canonical = normalize_initiator(task.get("initiator")) or "codex"
    progress = task_progress(task)
    spec = SOURCE_SPECS[canonical]
    return {
        "task_id": task.get("task_id"),
        "title": task.get("title", ""),
        "status": task.get("status"),
        "stage": task.get("stage"),
        "initiator": canonical,
        "hub": spec["hub_provider"],
        "origin_zh": spec["origin_zh"],
        "origin_en": spec["origin_en"],
        "pct": progress["pct"],
        "phase_zh": progress["phase_zh"],
        "phase_en": progress["phase_en"],
        "label_zh": progress["label_zh"],
        "label_en": progress["label_en"],
        "is_rework": progress["is_rework"],
        "updated_at": task.get("updated_at"),
    }


def derive_task_scope(
    tasks: list[dict[str, Any]],
    selected_task_id: str | None = None,
) -> dict[str, Any]:
    """Select one active direct task and build its display-only scope.

    ``selected_task_id`` lets concurrent direct tasks be inspected independently.
    A completed/stale selection falls back to the most recent executing task.
    """
    active = _active_tasks(tasks)
    cards = [_scope_card(task) for task in active]
    if not active:
        return {
            "active": False,
            "scope": "task",
            "initiator": None,
            "executor": None,
            "roles": {},
            "active_tasks": [],
        }

    selected = str(selected_task_id or "").strip()
    task = next((item for item in active if item.get("task_id") == selected), None) or active[0]
    canonical = normalize_initiator(task.get("initiator")) or "codex"
    spec = SOURCE_SPECS[canonical]
    review = supervisor_review(task)
    roles = copy.deepcopy(scope_roles(canonical))
    roles["advisor"]["review_status"] = review["status"]
    roles["advisor"]["reviewers"] = list(review["reviewers"])
    progress = task_progress(task)
    return {
        "active": True,
        "scope": "task",
        "task_id": task.get("task_id"),
        "title": task.get("title", ""),
        "status": task.get("status"),
        "stage": task.get("stage"),
        "initiator": canonical,
        "executor": DIRECT_EXECUTOR,
        "hub_model": spec["hub_provider"],
        "origin_zh": spec["origin_zh"],
        "origin_en": spec["origin_en"],
        "label_en": "This task only",
        "label_zh": "仅本次任务",
        "supervisor_review": review,
        "roles": roles,
        "progress": progress,
        "active_tasks": cards,
        "selected_task_id": task.get("task_id"),
    }


def apply_task_scope(nodes: list[dict[str, Any]], scope: dict[str, Any]) -> list[dict[str, Any]]:
    """Apply a derived scope to orbit nodes without mutating config or live quotas."""
    if not scope or not scope.get("active"):
        for node in nodes:
            node["task_progress"] = None
            node["scope_tasks"] = []
        return nodes

    role_map = scope.get("roles") or {}
    review = scope.get("supervisor_review") or supervisor_review({})
    progress = scope.get("progress") or {}
    active_tasks = list(scope.get("active_tasks") or [])
    for node in nodes:
        role = role_map.get(node.get("id"))
        if not isinstance(role, dict):
            continue
        node["name"] = role.get("name", node.get("name"))
        node["provider"] = role.get("provider", node.get("provider"))
        node["role_en"] = role.get("role_en", node.get("role_en"))
        node["role_zh"] = role.get("role_zh", node.get("role_zh"))
        node["task_scoped"] = True
        node["scope_task_id"] = scope.get("task_id")
        node["scope_label_en"] = scope.get("label_en")
        node["scope_label_zh"] = scope.get("label_zh")
        node["scope_origin_zh"] = scope.get("origin_zh")
        node["scope_origin_en"] = scope.get("origin_en")
        node["hub_model"] = scope.get("hub_model")
        node["quota_applicable"] = bool(role.get("quota_applicable"))
        node["quota_note_en"] = role.get("quota_note_en")
        node["quota_note_zh"] = role.get("quota_note_zh")
        if role.get("quota_owner"):
            node["quota_owner"] = role["quota_owner"]
        node["task_progress"] = progress
        node["scope_tasks"] = active_tasks
        if node.get("id") == "advisor":
            node["review_status"] = review.get("status", "pending")
            node["reviewed"] = bool(review.get("reviewed"))
            node["reviewers"] = list(review.get("reviewers") or supervisors_for(scope.get("initiator")))

        # Never present the configured Neon quota as the transient Codex quota.
        if not role.get("quota_applicable"):
            node.update({
                "remaining_pct": None,
                "burn_rate_pct_per_h": None,
                "eta_minutes": None,
                "resets_at": None,
                "window": "not_applicable",
                "source": "task_scoped",
                "synced_at": None,
                "reliability": "not_applicable",
                "pressure": "unknown",
            })

    # Keep the scoped task visible while it waits for acceptance, without
    # changing any other task record or satellite.
    executor_node = next((node for node in nodes if node.get("id") == "executor"), None)
    if executor_node is not None:
        satellites = executor_node.get("satellites") or []
        satellites = [sat for sat in satellites if sat.get("task_id") != scope.get("task_id")]
        satellites.insert(0, {
            "id": scope.get("task_id"),
            "label": scope.get("title") or scope.get("task_id"),
            "task_id": scope.get("task_id"),
            "review_status": review.get("status", "pending"),
            "task_scoped": True,
        })
        executor_node["satellites"] = satellites[:8]
        executor_node["concurrent"] = len(executor_node["satellites"])
        executor_node["active"] = True
    return nodes
