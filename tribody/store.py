"""Thread-safe local JSON / JSONL persistence for TriBody."""

from __future__ import annotations

import datetime as dt
import json
import threading
import uuid
from pathlib import Path
from typing import Any

from .config import ROLE_IDS, _atomic_write_json, ensure_initialized, load_config
from .task_scope import (
    DIRECT_EXECUTOR,
    normalize_initiator,
    supervisors_for,
)

_LOCK = threading.RLock()

VALID_STAGES = ("intake", "plan", "execute", "review", "done")
STAGE_DEFAULT_PROGRESS = {
    "intake": 5,
    "plan": 15,
    "execute": 40,
    "review": 88,
    "done": 100,
}


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _read_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def _append_jsonl(path: Path, record: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False) + "\n")


def _read_jsonl(path: Path, limit: int | None = None) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    rows: list[dict[str, Any]] = []
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
                if isinstance(item, dict):
                    rows.append(item)
            except ValueError:
                continue
    except OSError:
        return []
    if limit is not None and limit > 0:
        return rows[-limit:]
    return rows


class TriBodyStore:
    """Manages local telemetry, tasks, decisions, dispatches, gates, and token history."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        ensure_initialized(self.data_dir)

    @property
    def quotas_path(self) -> Path:
        return self.data_dir / "quotas.json"

    @property
    def tasks_path(self) -> Path:
        return self.data_dir / "tasks.json"

    @property
    def decisions_path(self) -> Path:
        return self.data_dir / "decisions.json"

    @property
    def sessions_path(self) -> Path:
        return self.data_dir / "sessions.json"

    @property
    def dispatches_path(self) -> Path:
        return self.data_dir / "dispatches.jsonl"

    @property
    def gates_path(self) -> Path:
        return self.data_dir / "advisor-gates.jsonl"

    @property
    def tokens_path(self) -> Path:
        return self.data_dir / "tokens.json"

    def get_config(self) -> dict[str, Any]:
        return load_config(self.data_dir)

    def get_quotas(self) -> dict[str, Any]:
        with _LOCK:
            raw = _read_json(self.quotas_path, {})
            out: dict[str, Any] = {}
            for role in ROLE_IDS:
                entry = raw.get(role) if isinstance(raw, dict) else None
                out[role] = entry if isinstance(entry, dict) else {
                    "remaining_pct": None,
                    "burn_rate_pct_per_h": None,
                    "eta_minutes": None,
                    "resets_at": None,
                    "window_label": "unknown",
                    "source": "unconfigured",
                    "synced_at": None,
                }
            return out

    def set_quota(
        self,
        role: str,
        remaining_pct: float | None,
        burn_rate_pct_per_h: float | None = None,
        window_label: str = "5h window",
        source: str = "manual",
        eta_minutes: int | None = None,
        resets_at: str | None = None,
        synced_at: str | None = None,
    ) -> dict[str, Any]:
        if role not in ROLE_IDS:
            raise ValueError(f"role must be one of {ROLE_IDS}")
        if remaining_pct is not None and not (0.0 <= float(remaining_pct) <= 100.0):
            raise ValueError("remaining_pct must be between 0 and 100")
        with _LOCK:
            data = self.get_quotas()
            if eta_minutes is None and remaining_pct is not None and burn_rate_pct_per_h and burn_rate_pct_per_h > 0:
                eta_minutes = int(round((float(remaining_pct) / float(burn_rate_pct_per_h)) * 60))
            data[role] = {
                "remaining_pct": round(float(remaining_pct), 2) if remaining_pct is not None else None,
                "burn_rate_pct_per_h": round(float(burn_rate_pct_per_h), 2) if burn_rate_pct_per_h is not None else None,
                "eta_minutes": eta_minutes,
                "resets_at": resets_at or None,
                "window_label": window_label,
                "source": source,
                "synced_at": synced_at or utc_now(),
            }
            _atomic_write_json(self.quotas_path, data)
            return data[role]

    def get_tasks(self) -> list[dict[str, Any]]:
        with _LOCK:
            raw = _read_json(self.tasks_path, [])
            if not isinstance(raw, list):
                return []
            for t in raw:
                if "stage" not in t:
                    t["stage"] = "done" if t.get("status") == "done" else ("review" if t.get("status") == "review" else "execute")
                if "progress" not in t:
                    t["progress"] = STAGE_DEFAULT_PROGRESS.get(t["stage"], 50)
            return raw

    def create_task(
        self,
        title: str,
        owner: str = "hub",
        project: str = "default",
        notes: str = "",
        track: str = "track2",
        status: str = "in_progress",
        stage: str | None = None,
        progress: int | None = None,
        initiator: str | None = None,
        executor: str | None = None,
        estimate_minutes: float | None = None,
        workspace: str | None = None,
        checks: list[str] | None = None,
        dispatch_decision: dict[str, Any] | None = None,
        category: str | None = None,
    ) -> dict[str, Any]:
        if owner not in ROLE_IDS:
            raise ValueError(f"owner must be one of {ROLE_IDS}")
        if initiator is not None and not str(initiator).strip():
            initiator = None
        canonical_initiator = normalize_initiator(initiator)
        if canonical_initiator and not executor:
            executor = DIRECT_EXECUTOR
        if initiator is not None and (canonical_initiator is None or executor != DIRECT_EXECUTOR):
            raise ValueError("initiator codex/antigravity requires executor dsh")
        title = title.strip()
        if not title:
            raise ValueError("title is required")
        resolved_stage = stage if stage in VALID_STAGES else ("done" if status == "done" else ("review" if status == "review" else "execute"))
        resolved_progress = (
            max(0, min(100, int(progress)))
            if progress is not None
            else STAGE_DEFAULT_PROGRESS.get(resolved_stage, 50)
        )
        now = utc_now()
        with _LOCK:
            tasks = self.get_tasks()
            task = {
                "task_id": f"T-{uuid.uuid4().hex[:6].upper()}",
                "title": title,
                "project": project.strip() or "default",
                "owner": owner,
                "track": track,
                "status": status,
                "stage": resolved_stage,
                "progress": resolved_progress,
                "notes": notes.strip(),
                "rework_count": 0,
                "receipt_verified": None,
                "events": [{"at": now, "detail": f"Created on {track} ({owner})"}],
                "created_at": now,
                "updated_at": now,
            }
            if canonical_initiator and executor == DIRECT_EXECUTOR:
                task["initiator"] = canonical_initiator
                task["executor"] = DIRECT_EXECUTOR
                task["supervisor_review"] = {
                    "status": "pending",
                    "reviewers": list(supervisors_for(canonical_initiator)),
                    "requested_at": now,
                    "evidence": None,
                }
            if estimate_minutes is not None:
                try:
                    task["estimate_minutes"] = max(1, min(10000, int(float(estimate_minutes))))
                except (TypeError, ValueError):
                    pass
            if workspace:
                task["workspace"] = str(workspace)
            if checks:
                task["checks"] = [str(item)[:300] for item in checks if str(item).strip()][:12]
            if category:
                task["category"] = str(category).strip()[:40]
            if isinstance(dispatch_decision, dict):
                task["dispatch_decision"] = {
                    "chosen": str(dispatch_decision.get("chosen") or "")[:40],
                    "recommended": str(dispatch_decision.get("recommended") or "")[:40],
                    "reason": " ".join(str(dispatch_decision.get("reason") or "").split())[:240],
                    "source": str(dispatch_decision.get("source") or "user")[:24],
                    "starts_external_client": False,
                }
            tasks.insert(0, task)
            _atomic_write_json(self.tasks_path, tasks)
            return task

    def mark_dispatch_origin(self, task_id: str, initiator: str, executor: str) -> dict[str, Any] | None:
        """Record a task-level direct-dispatch origin without touching other tasks."""
        canonical = normalize_initiator(initiator)
        if canonical is None or executor != DIRECT_EXECUTOR:
            return None
        with _LOCK:
            tasks = self.get_tasks()
            for task in tasks:
                if task.get("task_id") != task_id:
                    continue
                task["initiator"] = canonical
                task["executor"] = DIRECT_EXECUTOR
                review = task.get("supervisor_review")
                # Preserve an evidence-backed review if one already exists.
                if not (isinstance(review, dict) and review.get("status") == "reviewed" and review.get("evidence")):
                    task["supervisor_review"] = {
                        "status": "pending",
                        "reviewers": list(supervisors_for(canonical)),
                        "requested_at": task.get("created_at") or utc_now(),
                        "evidence": None,
                    }
                _atomic_write_json(self.tasks_path, tasks)
                return task
            return None

    def begin_task_execution(
        self,
        task_id: str,
        initiator: str | None = None,
        executor: str = DIRECT_EXECUTOR,
    ) -> dict[str, Any] | None:
        """Flip a reused task back to executing when a real run starts.

        Dry-runs never call this.  A task coming from review/blocked/done is a
        rework round: it turns orange and falls back into the development band.
        A fresh intake keeps a normal (non-rework) build transition.
        """
        canonical = normalize_initiator(initiator)
        if initiator is not None and (canonical is None or executor != DIRECT_EXECUTOR):
            return None
        with _LOCK:
            tasks = self.get_tasks()
            for task in tasks:
                if task.get("task_id") != task_id:
                    continue
                now = utc_now()
                previous_status = str(task.get("status") or "")
                previous_stage = str(task.get("stage") or "")
                try:
                    previous_progress = int(task.get("progress") or 0)
                except (TypeError, ValueError):
                    previous_progress = 0
                rework = (
                    previous_status in ("review", "blocked", "done")
                    or previous_stage == "review"
                )
                if rework:
                    # Exactly one increment per real run start; the final
                    # delivery must not count the rework again.
                    task["rework_count"] = int(task.get("rework_count") or 0) + 1
                    task["progress"] = 50
                    task.setdefault("events", []).append({
                        "at": now,
                        "kind": "rework",
                        "detail": f"Rework round #{task['rework_count']}",
                        "text": f"返工第 {task['rework_count']} 轮 · 回到开发",
                    })
                elif previous_stage in ("", "intake") or previous_progress <= 5:
                    # A new work order sitting at intake 5% enters development
                    # normally instead of being mislabelled as rework.
                    task["progress"] = STAGE_DEFAULT_PROGRESS["execute"]
                task["status"] = "in_progress"
                task["stage"] = "execute"
                task["owner"] = "executor"
                if canonical:
                    task["initiator"] = canonical
                    task["executor"] = DIRECT_EXECUTOR
                    review = task.get("supervisor_review")
                    if rework or not isinstance(review, dict):
                        task["supervisor_review"] = {
                            "status": "pending",
                            "reviewers": list(supervisors_for(canonical)),
                            "requested_at": now,
                            "evidence": None,
                        }
                    elif not review.get("reviewers"):
                        review["reviewers"] = list(supervisors_for(canonical))
                task["events"] = task.get("events", [])[-24:]
                task["updated_at"] = now
                _atomic_write_json(self.tasks_path, tasks)
                return task
            return None

    def append_task_event(
        self,
        task_id: str,
        kind: str,
        text: str,
        at: str | None = None,
    ) -> dict[str, Any]:
        """Append one public, bounded event to a task timeline."""
        with _LOCK:
            tasks = self.get_tasks()
            for task in tasks:
                if task.get("task_id") != task_id:
                    continue
                event = {
                    "at": at or utc_now(),
                    "kind": str(kind or "update")[:24],
                    "text": " ".join(str(text or "").split())[:160],
                }
                events = task.setdefault("events", [])
                events.append(event)
                task["events"] = events[-24:]
                task["updated_at"] = event["at"]
                _atomic_write_json(self.tasks_path, tasks)
                return task
            raise KeyError(f"task not found: {task_id}")

    def update_task(self, task_id: str, **updates: Any) -> dict[str, Any]:
        with _LOCK:
            tasks = self.get_tasks()
            for task in tasks:
                if task.get("task_id") == task_id:
                    now = utc_now()
                    events = task.setdefault("events", [])
                    previous_status = task.get("status")
                    previous_stage = task.get("stage")
                    for key in ("title", "project", "owner", "track", "status", "stage", "progress", "notes", "rework_count", "receipt_verified", "category"):
                        if key in updates and updates[key] is not None:
                            task[key] = updates[key]
                    if updates.get("status") == "done":
                        task["stage"] = "done"
                        task["progress"] = 100
                        events.append({"at": now, "kind": "done", "detail": "Marked done", "text": "验收完成 · 任务关闭"})
                    elif updates.get("status") == "review":
                        task["stage"] = "review"
                        task["progress"] = max(int(task.get("progress") or 0), 88)
                        events.append({"at": now, "kind": "review", "detail": "Moved to verification review", "text": "提交验收 · 等待顾问验收"})
                    elif updates.get("status") == "in_progress" and updates.get("rework_count") is not None:
                        task["stage"] = "execute"
                        task["progress"] = 50
                        events.append({
                            "at": now,
                            "kind": "rework",
                            "detail": f"Rework round #{task['rework_count']}",
                            "text": f"返工第 {task['rework_count']} 轮 · 回到开发",
                        })
                    report = updates.get("report")
                    if isinstance(report, str) and report.strip():
                        clean = " ".join(report.split())[:160]
                        task["public_stage_note"] = clean
                        events.append({"at": now, "kind": "report", "text": f"阶段结论 · {clean}"})
                    elif updates.get("stage") and updates.get("stage") != previous_stage:
                        stage_label = {
                            "intake": "接单",
                            "plan": "分析",
                            "execute": "开发",
                            "review": "待验收",
                            "done": "完成",
                        }.get(str(updates.get("stage")), "阶段更新")
                        events.append({"at": now, "kind": "report", "text": f"阶段更新 · {stage_label}"})
                    elif updates.get("status") == "in_progress" and previous_status != "in_progress" and previous_status is not None:
                        events.append({"at": now, "kind": "dispatch", "text": "恢复执行"})
                    task["events"] = events[-24:]
                    task["updated_at"] = now
                    _atomic_write_json(self.tasks_path, tasks)
                    return task
            raise KeyError(f"task not found: {task_id}")

    def record_supervisor_review(
        self,
        task_id: str,
        evidence: str,
        reviewers: list[str] | None = None,
    ) -> dict[str, Any]:
        """Record an explicit, public supervisor conclusion. Never calls a model."""
        clean = " ".join(str(evidence or "").split())[:240]
        if not clean:
            raise ValueError("evidence is required for a supervisor review")
        with _LOCK:
            tasks = self.get_tasks()
            for task in tasks:
                if task.get("task_id") != task_id:
                    continue
                canonical = normalize_initiator(task.get("initiator"))
                if canonical is None:
                    raise ValueError("task has no direct dispatch origin")
                assigned = list(reviewers or supervisors_for(canonical))
                task["supervisor_review"] = {
                    "status": "reviewed",
                    "reviewers": assigned,
                    "evidence": clean,
                    "reviewed_at": utc_now(),
                }
                events = task.setdefault("events", [])
                events.append({
                    "at": utc_now(),
                    "kind": "report",
                    "text": f"顾问评审完成 · {' + '.join(assigned)} · {clean}",
                })
                task["events"] = events[-24:]
                task["updated_at"] = utc_now()
                _atomic_write_json(self.tasks_path, tasks)
                return task
            raise KeyError(f"task not found: {task_id}")

    def get_decisions(self) -> list[dict[str, Any]]:
        with _LOCK:
            raw = _read_json(self.decisions_path, [])
            return raw if isinstance(raw, list) else []

    def create_decision(
        self,
        question: str,
        options: list[str],
        task_id: str | None = None,
        recommended: str | None = None,
    ) -> dict[str, Any]:
        with _LOCK:
            decisions = self.get_decisions()
            item = {
                "decision_id": f"D-{uuid.uuid4().hex[:6].upper()}",
                "task_id": task_id,
                "question": question.strip(),
                "options": [o.strip() for o in options if o.strip()],
                "recommended": recommended,
                "chosen": None,
                "status": "pending",
                "created_at": utc_now(),
                "resolved_at": None,
            }
            decisions.insert(0, item)
            _atomic_write_json(self.decisions_path, decisions)
            return item

    def resolve_decision(self, decision_id: str, chosen: str) -> dict[str, Any]:
        with _LOCK:
            decisions = self.get_decisions()
            for item in decisions:
                if item.get("decision_id") == decision_id:
                    item["chosen"] = chosen.strip()
                    item["status"] = "resolved"
                    item["resolved_at"] = utc_now()
                    _atomic_write_json(self.decisions_path, decisions)
                    return item
            raise KeyError(f"decision not found: {decision_id}")

    def get_sessions(self) -> list[dict[str, Any]]:
        with _LOCK:
            raw = _read_json(self.sessions_path, [])
            return raw if isinstance(raw, list) else []

    def upsert_session(
        self,
        session_id: str,
        role: str,
        label: str,
        status: str = "running",
        task_id: str | None = None,
    ) -> dict[str, Any]:
        if role not in ROLE_IDS:
            raise ValueError(f"role must be one of {ROLE_IDS}")
        with _LOCK:
            sessions = self.get_sessions()
            now = utc_now()
            for row in sessions:
                if row.get("session_id") == session_id:
                    row.update(role=role, label=label, status=status, task_id=task_id, updated_at=now)
                    _atomic_write_json(self.sessions_path, sessions)
                    return row
            row = {
                "session_id": session_id,
                "role": role,
                "label": label,
                "status": status,
                "task_id": task_id,
                "updated_at": now,
            }
            sessions.insert(0, row)
            _atomic_write_json(self.sessions_path, sessions[:60])
            return row

    def record_dispatch(
        self,
        source: str,
        target: str,
        summary: str,
        kind: str = "dispatch",
        status: str = "active",
        task_id: str | None = None,
        receipt_hash: str | None = None,
        initiator: str | None = None,
    ) -> dict[str, Any]:
        if source not in ROLE_IDS or target not in ROLE_IDS:
            raise ValueError(f"source/target must be one of {ROLE_IDS}")
        entry = {
            "event_id": f"EV-{uuid.uuid4().hex[:6].upper()}",
            "source": source,
            "target": target,
            "kind": kind,
            "summary": summary.strip(),
            "status": status,
            "task_id": task_id,
            "receipt_hash": receipt_hash,
            "at": utc_now(),
        }
        canonical = normalize_initiator(initiator)
        if canonical:
            entry["initiator"] = canonical
        with _LOCK:
            _append_jsonl(self.dispatches_path, entry)
        if entry.get("initiator") and target == "executor" and task_id:
            self.mark_dispatch_origin(task_id, entry["initiator"], DIRECT_EXECUTOR)
        return entry

    def get_dispatches(self, limit: int = 24) -> list[dict[str, Any]]:
        with _LOCK:
            rows = _read_jsonl(self.dispatches_path, limit=limit)
            rows.reverse()
            return rows

    def get_gates(self, limit: int = 50) -> list[dict[str, Any]]:
        with _LOCK:
            return _read_jsonl(self.gates_path, limit=limit)

    def append_gate(self, record: dict[str, Any]) -> None:
        with _LOCK:
            _append_jsonl(self.gates_path, record)

    def get_tokens(self, days: int = 7) -> dict[str, Any]:
        with _LOCK:
            raw = _read_json(self.tokens_path, None)
            if isinstance(raw, dict) and isinstance(raw.get("series"), list):
                series = raw["series"][-days:]
                totals = {r: sum(int(row.get(r, 0)) for row in series) for r in ROLE_IDS}
                grand = sum(totals.values())
                shares = {r: (totals[r] / grand if grand else 0.0) for r in ROLE_IDS}
                totals["total"] = grand
                return {
                    "days": days,
                    "totals": totals,
                    "shares": shares,
                    "series": series,
                    "is_demo": False,
                }
            return {
                "days": days,
                "totals": {"hub": 0, "executor": 0, "advisor": 0, "total": 0},
                "shares": {"hub": 0.0, "executor": 0.0, "advisor": 0.0},
                "series": [],
                "is_demo": False,
            }

    def record_token_day(self, date_str: str, hub: int, executor: int, advisor: int) -> dict[str, Any]:
        with _LOCK:
            raw = _read_json(self.tokens_path, {"series": []})
            series = raw.get("series", []) if isinstance(raw, dict) else []
            updated = False
            row = {
                "date": date_str,
                "label": date_str[5:],
                "hub": max(0, int(hub)),
                "executor": max(0, int(executor)),
                "advisor": max(0, int(advisor)),
                "total": max(0, int(hub)) + max(0, int(executor)) + max(0, int(advisor)),
            }
            for i, existing in enumerate(series):
                if existing.get("date") == date_str:
                    series[i] = row
                    updated = True
                    break
            if not updated:
                series.append(row)
                series.sort(key=lambda x: x.get("date", ""))
            _atomic_write_json(self.tokens_path, {"series": series[-90:]})
            return row
