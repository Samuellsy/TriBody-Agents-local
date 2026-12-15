"""Practical supervision layer: task cost ledger, timelines, alerts, dispatch advice.

Everything in this module is local and rule based.  It never calls a model,
never reads private transcripts, and never invents token or quota numbers: a
field is either reported/measured, explicitly marked estimated, or unknown.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import math
import re
import threading
from pathlib import Path
from typing import Any

from .config import _atomic_write_json
from .task_scope import (
    DIRECT_EXECUTOR,
    normalize_initiator,
    public_timeline,
    task_progress,
)

_LOCK = threading.RLock()

SETTINGS_FILE = "settings.json"
COST_FILE = "cost-events.jsonl"
ANOMALY_FILE = "anomaly-state.json"

DEFAULT_SETTINGS: dict[str, Any] = {
    "thresholds": {
        "idle_minutes": 30,
        "repeat_failure_count": 2,
        "consecutive_rework": 2,
        "duration_over_estimate": 2.0,
        "low_quota_pct": 15.0,
        "context_alert_pct": 85.0,
    },
    "automation": {
        "auto_accept": False,
        "auto_rework": False,
        "max_retries": 2,
    },
}

ROLE_ORDER = ("executor", "hub", "advisor", "other")
PHASE_ORDER = ("develop", "verify", "rework", "other")
ROLE_LABELS = {
    "executor": ("执行", "Executor"),
    "hub": ("中枢", "Hub"),
    "advisor": ("监工", "Supervisor"),
    "other": ("其他", "Other"),
}
PHASE_LABELS = {
    "develop": ("开发", "Build"),
    "verify": ("验收", "Verify"),
    "rework": ("返工", "Rework"),
    "other": ("其他", "Other"),
}
PHASE_FOR_KIND = {
    "intake": "develop",
    "dispatch": "develop",
    "executor_end": "verify",
    "report": "verify",
    "review": "verify",
    "done": "verify",
    "rework": "rework",
}
ROLE_FOR_PHASE = {
    "intake": "hub",
    "plan": "hub",
    "develop": "executor",
    "selftest": "executor",
    "review": "advisor",
    "done": "hub",
    "rework": "executor",
}


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _iso(value: Any) -> dt.datetime | None:
    if not value:
        return None
    try:
        stamp = dt.datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=dt.timezone.utc)
    return stamp.astimezone(dt.timezone.utc)


def _ms(start: Any, end: Any) -> int | None:
    a, b = _iso(start), _iso(end)
    if a is None or b is None or b < a:
        return None
    return int((b - a).total_seconds() * 1000)


def _finite(value: Any) -> float | None:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) else None


def _nonneg_int(value: Any) -> int | None:
    n = _finite(value)
    if n is None or n < 0:
        return None
    return int(round(n))


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _safe_text(value: Any, limit: int = 160) -> str:
    return " ".join(str(value or "").replace("\r", " ").replace("\n", " ").split())[:limit]


def load_settings(data_dir: Path) -> dict[str, Any]:
    path = Path(data_dir) / SETTINGS_FILE
    raw: Any = {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    if not isinstance(raw, dict):
        raw = {}
    return _validate_settings(raw)


def _validate_settings(raw: dict[str, Any]) -> dict[str, Any]:
    thresholds = raw.get("thresholds") if isinstance(raw.get("thresholds"), dict) else {}
    automation = raw.get("automation") if isinstance(raw.get("automation"), dict) else {}
    defaults = DEFAULT_SETTINGS
    out = {"thresholds": {}, "automation": {}}
    bounds = {
        "idle_minutes": (1, 1440),
        "repeat_failure_count": (1, 20),
        "consecutive_rework": (1, 20),
        "duration_over_estimate": (1.0, 20.0),
        "low_quota_pct": (0.0, 100.0),
        "context_alert_pct": (10.0, 100.0),
    }
    for key, (low, high) in bounds.items():
        value = _finite(thresholds.get(key))
        fallback = defaults["thresholds"][key]
        out["thresholds"][key] = round(_clamp(value if value is not None else fallback, low, high), 2)
    out["automation"]["auto_accept"] = bool(automation.get("auto_accept", False))
    out["automation"]["auto_rework"] = bool(automation.get("auto_rework", False))
    retries = _nonneg_int(automation.get("max_retries"))
    out["automation"]["max_retries"] = int(_clamp(retries if retries is not None else 2, 0, 10))
    return out


def save_settings(data_dir: Path, patch: dict[str, Any]) -> dict[str, Any]:
    current = load_settings(data_dir)
    if isinstance(patch.get("thresholds"), dict):
        current["thresholds"].update(patch["thresholds"])
    if isinstance(patch.get("automation"), dict):
        current["automation"].update(patch["automation"])
    clean = _validate_settings(current)
    with _LOCK:
        _atomic_write_json(Path(data_dir) / SETTINGS_FILE, clean)
    return clean


# --------------------------------------------------------------------------- #
# Cost ledger
# --------------------------------------------------------------------------- #

def _read_events(data_dir: Path) -> list[dict[str, Any]]:
    path = Path(data_dir) / COST_FILE
    rows: list[dict[str, Any]] = []
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except ValueError:
                continue
            if isinstance(item, dict):
                rows.append(item)
    except OSError:
        return []
    return rows


def _append_event(data_dir: Path, event: dict[str, Any]) -> None:
    path = Path(data_dir) / COST_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(event, ensure_ascii=False) + "\n")


def normalize_usage(values: dict[str, Any] | None) -> dict[str, int]:
    """Return non-negative numeric usage only; unknown fields are omitted."""
    raw = values if isinstance(values, dict) else {}
    out: dict[str, int] = {}
    for key in (
        "input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens",
        "total_tokens", "session_total_tokens", "context_tokens", "context_window",
        "non_cached_input_tokens", "model_calls",
    ):
        n = _nonneg_int(raw.get(key))
        if n is not None:
            out[key] = n
    return out


def _normalize_codex_session(raw: dict[str, Any] | None) -> dict[str, Any]:
    """Keep only documented Codex numeric fields; no paths or content."""
    source = raw if isinstance(raw, dict) else {}
    out: dict[str, Any] = {}
    for key in (
        "context_tokens", "context_window", "session_cumulative_tokens",
        "input_tokens", "cache_read_tokens", "output_tokens",
    ):
        n = _nonneg_int(source.get(key))
        if n is not None:
            out[key] = n
    pct = _finite(source.get("cache_hit_pct"))
    if pct is not None:
        out["cache_hit_pct"] = round(_clamp(pct, 0, 100), 1)
    return out


def record_cost_event(
    data_dir: Path,
    *,
    task_id: str,
    project: str = "default",
    role: str = "executor",
    phase: str = "",
    kind: str = "usage",
    values: dict[str, Any] | None = None,
    quota_pct: float | None = None,
    source: str = "api",
    quality: str = "measured",
    session_id: str = "",
    run_id: str = "",
    round_no: int = 0,
    quotas: dict[str, Any] | None = None,
    active_tasks: int | None = None,
    codex_session: dict[str, Any] | None = None,
    note: str = "",
    at: str | None = None,
    provider: str = "",
    usage_key: str = "",
) -> dict[str, Any]:
    role = role if role in ROLE_LABELS else "other"
    quality = quality if quality in ("measured", "estimated", "unknown") else "estimated"
    event = {
        "event_id": "CE-" + hashlib.sha256(f"{task_id}:{utc_now()}:{id(values)}".encode()).hexdigest()[:10].upper(),
        "task_id": str(task_id or "").strip(),
        "project": _safe_text(project, 80) or "default",
        "role": role,
        "phase": phase if phase in PHASE_LABELS else "",
        "kind": kind,
        "at": at or utc_now(),
        "values": normalize_usage(values),
        "source": _safe_text(source, 24) or "api",
        "quality": quality,
        "session_id": _safe_text(session_id, 80),
        "run_id": _safe_text(run_id, 80),
        "round": max(0, int(round_no or 0)),
        "note": _safe_text(note, 160),
    }
    if provider:
        event["provider"] = _safe_text(provider, 24)
    if usage_key:
        event["usage_key"] = _safe_text(usage_key, 200)
    if quotas:
        clean_quotas: dict[str, float] = {}
        for role_id, entry in quotas.items():
            pct = _finite((entry or {}).get("remaining_pct") if isinstance(entry, dict) else entry)
            if pct is not None:
                clean_quotas[str(role_id)] = round(_clamp(pct, 0, 100), 2)
        event["quotas"] = clean_quotas
    raw_values = values if isinstance(values, dict) else {}
    reported_quota = _finite(raw_values.get("quota_pct"))
    if reported_quota is None:
        reported_quota = _finite(quota_pct)
    if reported_quota is not None and reported_quota >= 0:
        event["quota_pct"] = round(_clamp(reported_quota, 0, 100), 4)
    if active_tasks is not None:
        event["active_tasks"] = max(0, int(active_tasks))
    clean_codex = _normalize_codex_session(codex_session)
    if clean_codex:
        event["codex_session"] = clean_codex
    # Snapshot events deliberately carry no token values.
    if kind.startswith("snapshot_"):
        event["values"] = {}
    with _LOCK:
        _append_event(Path(data_dir), event)
    return event


def _event_usage(event: dict[str, Any]) -> dict[str, int]:
    values = event.get("values") if isinstance(event.get("values"), dict) else {}
    inp = _nonneg_int(values.get("input_tokens")) or 0
    cache = _nonneg_int(values.get("cache_read_tokens")) or 0
    output = _nonneg_int(values.get("output_tokens")) or 0
    explicit_total = _nonneg_int(values.get("total_tokens"))
    explicit_non_cached = _nonneg_int(values.get("non_cached_input_tokens"))
    non_cached = explicit_non_cached if explicit_non_cached is not None else max(0, inp - cache)
    if explicit_total is not None and not (inp or cache or output):
        total = explicit_total
        non_cached = max(0, explicit_total - cache - output)
    elif explicit_total is not None:
        total = explicit_total
    else:
        total = non_cached + cache + output
    return {
        "input": inp,
        "cache_read": cache,
        "non_cached": non_cached,
        "output": output,
        "total": total,
        "session_total": _nonneg_int(values.get("session_total_tokens")) or 0,
        "context": _nonneg_int(values.get("context_tokens")),
        "window": _nonneg_int(values.get("context_window")),
    }


def _empty_tokens() -> dict[str, int]:
    return {"input": 0, "cache_read": 0, "non_cached": 0, "output": 0, "total": 0}


def _add_tokens(into: dict[str, int], usage: dict[str, int]) -> None:
    for key in into:
        into[key] += int(usage.get(key) or 0)


def _fee_config(config: dict[str, Any] | None) -> dict[str, Any]:
    pricing = (config or {}).get("pricing") if isinstance((config or {}).get("pricing"), dict) else {}
    currency = _safe_text(pricing.get("currency"), 8)
    unit = _safe_text(pricing.get("unit"), 24)
    rates = pricing.get("rates") if isinstance(pricing.get("rates"), dict) else {}
    return {"currency": currency, "unit": unit or "per_1m_tokens", "rates": rates}


def _role_fee(tokens: dict[str, int], rates: dict[str, Any], unit: str) -> float | None:
    if unit != "per_1m_tokens" or not rates:
        return None
    pieces = {
        "input": _finite(rates.get("input")),
        "cache_read": _finite(rates.get("cache_read")),
        "output": _finite(rates.get("output")),
    }
    if any(v is None or v < 0 for v in pieces.values()):
        return None
    amount = (
        tokens["non_cached"] / 1_000_000 * pieces["input"]
        + tokens["cache_read"] / 1_000_000 * pieces["cache_read"]
        + tokens["output"] / 1_000_000 * pieces["output"]
    )
    return round(amount, 8)


def _snapshot_quota_delta(events: list[dict[str, Any]]) -> dict[str, Any]:
    starts = [e for e in events if e.get("kind") == "snapshot_start"]
    ends = [e for e in events if e.get("kind") == "snapshot_end"]
    deltas: dict[str, float] = {}
    exclusive = False
    for start in reversed(starts):
        run_id = start.get("run_id")
        end = next((e for e in ends if run_id and e.get("run_id") == run_id), None)
        if end is None:
            continue
        if start.get("active_tasks") == 1 and end.get("active_tasks") == 1:
            exclusive = True
        for role, before in (start.get("quotas") or {}).items():
            after = (end.get("quotas") or {}).get(role)
            b, a = _finite(before), _finite(after)
            if b is not None and a is not None and b >= a:
                deltas[role] = round(deltas.get(role, 0.0) + (b - a), 2)
    if not deltas:
        return {"source": "unknown", "exact": False, "delta_pct": {}, "note": "no paired snapshots"}
    return {
        "source": "account_delta_estimated",
        "exact": False,
        "delta_pct": deltas,
        "note": "account-level change, not a precise per-task measurement; exclusive_interval=" + str(exclusive).lower(),
    }


def _codex_session_delta(events: list[dict[str, Any]]) -> dict[str, Any]:
    """Difference between paired Codex snapshots, estimate only.

    The local token_count stream is global to the Codex account/session.  A
    non-negative pair delta is useful as a *session* estimate when exactly one
    task was active, but it can still include another session, a switch, or a
    reset.  Therefore it is never marked exact and missing/reset pairs stay
    unknown rather than being guessed.
    """
    starts = [e for e in events if e.get("kind") == "snapshot_start"]
    ends = [e for e in events if e.get("kind") == "snapshot_end"]
    for start in starts:
        run_id = start.get("run_id")
        end = next((e for e in ends if run_id and e.get("run_id") == run_id), None)
        if end is None:
            continue
        before = start.get("codex_session") if isinstance(start.get("codex_session"), dict) else {}
        after = end.get("codex_session") if isinstance(end.get("codex_session"), dict) else {}
        before_total = _nonneg_int(before.get("session_cumulative_tokens"))
        after_total = _nonneg_int(after.get("session_cumulative_tokens"))
        if before_total is None or after_total is None or after_total < before_total:
            continue
        before_cache = _nonneg_int(before.get("cache_read_tokens"))
        after_cache = _nonneg_int(after.get("cache_read_tokens"))
        delta_cache = None
        if before_cache is not None and after_cache is not None and after_cache >= before_cache:
            delta_cache = after_cache - before_cache
        return {
            "available": True,
            "source": "codex_session_delta_estimated",
            "exact": False,
            "delta_tokens": after_total - before_total,
            "delta_cache_read_tokens": delta_cache,
            "exclusive_interval": start.get("active_tasks") == 1 and end.get("active_tasks") == 1,
            "note": "Codex token_count is session-global; concurrent tasks, session switch or reset are unknown",
        }
    return {
        "available": False,
        "source": "unknown",
        "exact": False,
        "note": "no paired Codex numeric snapshots",
    }


def build_task_cost(task: dict[str, Any], events: list[dict[str, Any]], config: dict[str, Any] | None) -> dict[str, Any]:
    task_id = str(task.get("task_id") or "")
    own = [e for e in events if e.get("task_id") == task_id]
    usage_events = [e for e in own if e.get("kind") in ("usage", "report")]
    quality_values = {e.get("quality") for e in usage_events if e.get("quality") in ("measured", "estimated")}
    quality = "measured" if quality_values == {"measured"} else ("estimated" if quality_values else "unknown")
    by_role: dict[str, dict[str, Any]] = {}
    by_phase: dict[str, dict[str, Any]] = {}
    sessions: dict[str, int] = {}
    quota_reported = 0.0
    has_quota = False
    for event in usage_events:
        usage = _event_usage(event)
        role = event.get("role") if event.get("role") in ROLE_LABELS else "other"
        phase = event.get("phase") or PHASE_FOR_KIND.get(str(event.get("kind")), "other")
        phase = phase if phase in PHASE_LABELS else "other"
        for bucket, key in ((by_role, role), (by_phase, phase)):
            row = bucket.setdefault(key, {
                "tokens": _empty_tokens(),
                "records": 0,
                "measured": 0,
                "estimated": 0,
            })
            _add_tokens(row["tokens"], usage)
            row["records"] += 1
            row["measured" if event.get("quality") == "measured" else "estimated"] += 1
        session_id = str(event.get("session_id") or "")
        if session_id and usage["session_total"]:
            sessions[session_id] = max(sessions.get(session_id, 0), usage["session_total"])
        raw_quota = _finite((event.get("values") or {}).get("quota_pct")) if isinstance(event.get("values"), dict) else None
        # quota_pct is accepted on the top level too for direct API calls.
        raw_quota = _finite(event.get("quota_pct")) if raw_quota is None else raw_quota
        if raw_quota is not None and raw_quota >= 0:
            quota_reported += raw_quota
            has_quota = True

    pricing = _fee_config(config)
    measured_tokens = _empty_tokens()
    for row in by_role.values():
        _add_tokens(measured_tokens, row["tokens"])
    fees: dict[str, float] = {}
    for role, row in by_role.items():
        rates = pricing["rates"].get(role) if isinstance(pricing["rates"], dict) else None
        if isinstance(rates, dict):
            amount = _role_fee(row["tokens"], rates, pricing["unit"])
            if amount is not None:
                fees[role] = amount
    fee_available = bool(fees) and quality == "measured" and bool(pricing["currency"]) and pricing["unit"] == "per_1m_tokens"
    fee: dict[str, Any] = {
        "available": fee_available,
        "currency": pricing["currency"] or None,
        "unit": pricing["unit"],
        "amount": round(sum(fees.values()), 8) if fee_available else None,
        "by_role": fees if fee_available else {},
        "reason": None if fee_available else ("rate_not_configured" if not fees else "currency_or_unit_missing"),
    }
    if fees and quality != "measured":
        fee["reason"] = "only_measured_tokens_are_billed"
    quota = _snapshot_quota_delta(own)
    if has_quota:
        quota = {
            "source": "reported",
            "exact": True,
            "delta_pct": {"task": round(quota_reported, 2)},
            "note": "explicitly reported for this task",
        }
    return {
        "task_id": task_id,
        "available": bool(usage_events),
        "quality": quality,
        "by_role": {key: by_role[key] for key in ROLE_ORDER if key in by_role},
        "by_phase": {key: by_phase[key] for key in PHASE_ORDER if key in by_phase},
        "tokens": measured_tokens,
        "session_cumulative_tokens": sum(sessions.values()),
        "sessions": [{"session_id": key, "tokens": value} for key, value in sorted(sessions.items())],
        "quota": quota,
        "codex_session": _codex_session_delta(own),
        "fee": fee,
        "records": len(usage_events),
        "source_note": "" if usage_events else "no usage was reported for this task",
    }


def _task_role(task: dict[str, Any]) -> str:
    return "executor" if str(task.get("owner")) == "executor" else ("hub" if str(task.get("owner")) == "hub" else "advisor")


def derive_durations(task: dict[str, Any], now: str | None = None) -> dict[str, Any]:
    now = now or utc_now()
    events = [e for e in (task.get("events") or []) if isinstance(e, dict)]
    created_at = task.get("created_at") or (events[0].get("at") if events else None)
    dispatch_at = next((e.get("at") for e in events if str(e.get("kind") or "") == "dispatch"
                        or str(e.get("detail") or "").startswith(("Dispatch started", "Dispatched"))), None)
    executor_end = next((e.get("at") for e in events if str(e.get("kind") or "") == "executor_end"
                         or str(e.get("detail") or "").startswith("Executor finished")), None)
    review_at = next((e.get("at") for e in events if str(e.get("kind") or "") == "review"
                      or str(e.get("detail") or "").startswith("Moved to verification review")), None)
    done_at = next((e.get("at") for e in events if str(e.get("kind") or "") == "done"
                    or str(e.get("detail") or "").startswith("Marked done")), None)
    rework_starts = [e.get("at") for e in events if str(e.get("kind") or "") == "rework"
                     or str(e.get("detail") or "").startswith("Rework round")]
    rework_ms = 0
    saw_open_rework = False
    for start in rework_starts:
        end = next((e.get("at") for e in events if _iso(e.get("at")) and _iso(start)
                    and _iso(e.get("at")) > _iso(start)
                    and str(e.get("kind") or "") in ("executor_end", "done")), None)
        span = _ms(start, end)
        if span is None:
            span = _ms(start, now)
            saw_open_rework = True
        rework_ms += span or 0

    total_ms = _ms(created_at, done_at or now)
    exec_ms = _ms(dispatch_at, executor_end)
    if exec_ms is None and dispatch_at and not done_at:
        exec_ms = _ms(dispatch_at, now)
    wait_ms = _ms(executor_end, done_at or review_at)
    if wait_ms is None and executor_end and not done_at and task.get("status") in ("review", "in_progress"):
        wait_ms = _ms(executor_end, now)
    quality = "measured" if (dispatch_at and executor_end and (done_at or review_at)) else (
        "partial" if (dispatch_at or executor_end) else "unknown"
    )
    return {
        "created_at": created_at,
        "dispatch_at": dispatch_at,
        "executor_end_at": executor_end,
        "review_at": review_at,
        "done_at": done_at,
        "total_ms": total_ms,
        "exec_ms": exec_ms,
        "wait_ms": wait_ms,
        "rework_ms": rework_ms if rework_starts else None,
        "quality": quality,
        "has_activity_evidence": bool(dispatch_at or executor_end or review_at or done_at),
        "open_rework": saw_open_rework,
    }


def first_acceptance(task: dict[str, Any]) -> dict[str, Any]:
    events = [e for e in (task.get("events") or []) if isinstance(e, dict)]
    first_review = next((i for i, e in enumerate(events) if str(e.get("kind") or "") == "review"
                         or str(e.get("detail") or "").startswith("Moved to verification review")), None)
    auto = task.get("auto_accept") if isinstance(task.get("auto_accept"), dict) else None
    if first_review is None:
        if task.get("status") == "done" and auto and auto.get("status") == "passed":
            return {"result": "auto_passed", "label_zh": "程序验收通过（非监工评审）", "label_en": "Automated check passed (not supervisor review)"}
        if task.get("status") == "done":
            return {"result": "done_without_review", "label_zh": "直接完成，无验收记录", "label_en": "Done without a review event"}
        return {"result": "not_reviewed", "label_zh": "尚未送验", "label_en": "Not submitted for review"}
    after = events[first_review + 1:]
    rework = next((e for e in after if str(e.get("kind") or "") == "rework"), None)
    done = next((e for e in after if str(e.get("kind") or "") == "done"), None)
    if rework is not None and (done is None or events.index(rework) < events.index(done)):
        return {"result": "returned", "label_zh": "首次验收退回", "label_en": "Returned on first review", "at": rework.get("at")}
    if done is not None:
        return {"result": "passed", "label_zh": "首次验收通过", "label_en": "Passed first review", "at": done.get("at")}
    return {"result": "pending", "label_zh": "等待首次验收", "label_en": "Awaiting first review"}


def _timeline(task: dict[str, Any]) -> list[dict[str, Any]]:
    rows = public_timeline(task)
    out = []
    for row in rows:
        phase = row.get("phase") or "develop"
        out.append({
            "at": row.get("at"),
            "phase": phase,
            "role": ROLE_FOR_PHASE.get(phase, "executor"),
            "text": _safe_text(row.get("text"), 160),
        })
    return out


def _project_rollup(tasks: list[dict[str, Any]], reports: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    projects: dict[str, dict[str, Any]] = {}
    for task in tasks:
        project = _safe_text(task.get("project"), 80) or "default"
        row = projects.setdefault(project, {
            "project": project, "tasks": 0, "done": 0, "review": 0,
            "rework": 0, "measured_tokens": 0, "measured_duration_ms": 0,
            "unmeasured_tasks": 0,
        })
        row["tasks"] += 1
        if task.get("status") == "done":
            row["done"] += 1
        if task.get("status") == "review":
            row["review"] += 1
        row["rework"] += int(task.get("rework_count") or 0)
        report = reports.get(str(task.get("task_id")))
        if report and report.get("cost", {}).get("available"):
            row["measured_tokens"] += int(report["cost"].get("tokens", {}).get("total") or 0)
            if report.get("durations", {}).get("quality") == "measured" and report["durations"].get("total_ms"):
                row["measured_duration_ms"] += int(report["durations"]["total_ms"])
            else:
                row["unmeasured_tasks"] += 1
        else:
            row["unmeasured_tasks"] += 1
    return sorted(projects.values(), key=lambda r: (-r["tasks"], r["project"]))


def build_cost_report(
    tasks: list[dict[str, Any]],
    data_dir: Path,
    config: dict[str, Any] | None = None,
    *,
    task_id: str | None = None,
    project: str | None = None,
    now: str | None = None,
) -> dict[str, Any]:
    events = _read_events(Path(data_dir))
    selected = [t for t in tasks if isinstance(t, dict)]
    if project:
        selected = [t for t in selected if str(t.get("project") or "default") == project]
    reports: dict[str, dict[str, Any]] = {}
    for task in selected:
        tid = str(task.get("task_id") or "")
        cost = build_task_cost(task, events, config)
        reports[tid] = {
            "task_id": tid,
            "title": task.get("title", ""),
            "project": task.get("project", "default"),
            "status": task.get("status"),
            "owner": task.get("owner"),
            "executor": task.get("executor") or (DIRECT_EXECUTOR if task.get("initiator") else task.get("owner") or "unknown"),
            "initiator": normalize_initiator(task.get("initiator")),
            "rework_count": int(task.get("rework_count") or 0),
            "progress": task_progress(task),
            "timeline": _timeline(task),
            "durations": derive_durations(task, now=now),
            "first_acceptance": first_acceptance(task),
            "cost": cost,
            "interventions": sum(1 for e in (task.get("events") or [])
                                 if isinstance(e, dict) and str(e.get("kind") or "") in ("report", "rework", "review")),
            "anomalies": [],
        }
    by_executor: dict[str, dict[str, Any]] = {}
    for report in reports.values():
        key = str(report.get("executor") or "unknown")
        row = by_executor.setdefault(key, {
            "executor": key, "tasks": 0, "done": 0, "rework": 0,
            "measured_duration_ms": 0, "measured_tokens": 0, "unmeasured": 0,
        })
        row["tasks"] += 1
        if report.get("status") == "done":
            row["done"] += 1
        row["rework"] += int(report.get("rework_count") or 0)
        if report["durations"].get("quality") == "measured" and report["durations"].get("total_ms"):
            row["measured_duration_ms"] += int(report["durations"]["total_ms"])
        else:
            row["unmeasured"] += 1
        if report["cost"].get("available"):
            row["measured_tokens"] += int(report["cost"].get("tokens", {}).get("total") or 0)
    selected_reports = [reports[tid] for tid in reports if not task_id or tid == task_id]
    return {
        "reports": selected_reports,
        "by_task": {r["task_id"]: r for r in selected_reports},
        "projects": _project_rollup(selected, reports),
        "by_executor": sorted(by_executor.values(), key=lambda r: (-r["tasks"], r["executor"])),
        "filters": {"task_id": task_id or "", "project": project or ""},
        "currency": _fee_config(config)["currency"] or None,
        "price_unit": _fee_config(config)["unit"],
        "source_note": "token values come only from explicit API/CLI/executor reports; snapshot quota deltas are estimate-only",
    }


# --------------------------------------------------------------------------- #
# Anomalies
# --------------------------------------------------------------------------- #

def _ack_state(data_dir: Path) -> dict[str, Any]:
    try:
        raw = json.loads((Path(data_dir) / ANOMALY_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def acknowledge_anomaly(data_dir: Path, anomaly_id: str, action: str = "ack", minutes: int = 30) -> dict[str, Any]:
    action = action if action in ("ack", "ignore") else "ack"
    now = dt.datetime.now(dt.timezone.utc)
    entry = {"status": action, "at": now.isoformat(timespec="seconds").replace("+00:00", "Z")}
    if action == "ignore":
        entry["until"] = (now + dt.timedelta(minutes=max(1, min(1440, int(minutes))))).isoformat(timespec="seconds").replace("+00:00", "Z")
    with _LOCK:
        state = _ack_state(Path(data_dir))
        state[str(anomaly_id)] = entry
        _atomic_write_json(Path(data_dir) / ANOMALY_FILE, state)
    return {"anomaly_id": anomaly_id, **entry}


def _failure_signature(text: str) -> str:
    norm = re.sub(r"\s+", " ", str(text or "").lower())
    norm = re.sub(r"\b\d+\b", "#", norm)
    return norm[:120]


def derive_anomalies(
    tasks: list[dict[str, Any]],
    quotas: dict[str, Any],
    settings: dict[str, Any],
    dispatches: list[dict[str, Any]] | None = None,
    *,
    data_dir: Path | None = None,
    reports: dict[str, dict[str, Any]] | None = None,
    context: dict[str, Any] | None = None,
    now: str | None = None,
) -> list[dict[str, Any]]:
    thresholds = settings.get("thresholds") or DEFAULT_SETTINGS["thresholds"]
    now_iso = now or utc_now()
    current = _iso(now_iso) or dt.datetime.now(dt.timezone.utc)
    dispatches = dispatches or []
    reports = reports or {}
    raw: list[dict[str, Any]] = []

    def add(kind: str, severity: str, task_id: str, title: str, reason_zh: str, reason_en: str,
            suggestion_zh: str, suggestion_en: str, signature: str) -> dict[str, Any]:
        digest = hashlib.sha256(f"{kind}:{task_id}:{signature}".encode()).hexdigest()[:10]
        anomaly = {
            "id": f"{kind}:{task_id or 'system'}:{digest}",
            "kind": kind,
            "severity": severity,
            "task_id": task_id or None,
            "title": _safe_text(title, 120),
            "reason_zh": _safe_text(reason_zh, 200),
            "reason_en": _safe_text(reason_en, 200),
            "suggestion_zh": _safe_text(suggestion_zh, 200),
            "suggestion_en": _safe_text(suggestion_en, 200),
            "created_at": now_iso,
            "source": "local_rules",
        }
        raw.append(anomaly)
        return anomaly

    for task in tasks:
        if not isinstance(task, dict):
            continue
        tid = str(task.get("task_id") or "")
        status = str(task.get("status") or "")
        # "Waiting on a human" is a normal state, never an anomaly:
        # review = awaiting acceptance, blocked = deliberately parked, done =
        # finished. Only a task that still claims to be executing can be stuck.
        working = status == "in_progress"
        active = working or status in ("review", "blocked")
        updated = _iso(task.get("updated_at") or task.get("created_at"))
        # A live dispatch means an executor is supposed to be producing events.
        # Without one, a quiet task is simply idle, not stuck.
        has_live_dispatch = any(
            isinstance(d, dict)
            and str(d.get("task_id") or "") == tid
            and str(d.get("status") or "") == "active"
            for d in dispatches
        )
        if (working and has_live_dispatch and updated
                and (current - updated).total_seconds() > float(thresholds["idle_minutes"]) * 60):
            idle_min = int((current - updated).total_seconds() // 60)
            add("stalled", "medium", tid, task.get("title", ""),
                f"执行者已 {idle_min} 分钟没有产生新事件（疑似卡住）",
                f"The executor produced no new events for {idle_min} minutes",
                "确认进程是否还活着；必要时终止并重新派单。",
                "Check whether the process is alive; kill and re-dispatch if needed.",
                str(task.get("updated_at") or ""))
        failure_texts = []
        for event in task.get("events") or []:
            if not isinstance(event, dict):
                continue
            text = f"{event.get('text') or ''} {event.get('detail') or ''}"
            if re.search(r"fail|failed|失败|阻塞|timeout", text, re.I):
                failure_texts.append(_failure_signature(text))
        for dispatch in dispatches:
            if isinstance(dispatch, dict) and str(dispatch.get("task_id") or "") == tid and str(dispatch.get("status") or "") in ("failed", "timeout"):
                failure_texts.append(_failure_signature(dispatch.get("summary") or dispatch.get("status") or "failed"))
        if failure_texts:
            counts: dict[str, int] = {}
            for sig in failure_texts:
                counts[sig] = counts.get(sig, 0) + 1
            sig, count = max(counts.items(), key=lambda item: item[1])
            if count >= int(thresholds["repeat_failure_count"]):
                add("repeat_failure", "high", tid, task.get("title", ""),
                    f"同一失败已出现 {count} 次", f"The same failure appeared {count} times",
                    "先定位根因并补测试，不要原样重试。", "Find the root cause and add a test before retrying.",
                    sig)
        if int(task.get("rework_count") or 0) >= int(thresholds["consecutive_rework"]):
            add("rework", "high", tid, task.get("title", ""),
                f"已连续返工 {task.get('rework_count')} 轮", f"{task.get('rework_count')} rework rounds",
                "暂停自动返工，和用户复盘验收标准。", "Pause automatic rework and review the acceptance criteria.",
                str(task.get("rework_count")))
        estimate = _finite(task.get("estimate_minutes"))
        created = _iso(task.get("created_at"))
        if working and estimate and created:
            elapsed_min = (current - created).total_seconds() / 60
            limit = estimate * float(thresholds["duration_over_estimate"])
            if elapsed_min > limit:
                add("overtime", "medium", tid, task.get("title", ""),
                    f"已耗时 {int(elapsed_min)} 分钟，超过预估 {int(estimate)} 分钟的 {thresholds['duration_over_estimate']} 倍",
                    f"{int(elapsed_min)} min elapsed; over {thresholds['duration_over_estimate']}x the {int(estimate)} min estimate",
                    "检查范围是否膨胀；必要时缩小交付或拆单。", "Check scope creep; split or narrow the delivery.",
                    f"{task.get('updated_at') or ''}:{int(elapsed_min)}")
        events = [e for e in (task.get("events") or []) if isinstance(e, dict)]
        ended = any(str(e.get("kind") or "") == "executor_end" or str(e.get("detail") or "").startswith("Executor finished") for e in events)
        has_receipt = task.get("receipt_verified") is not None or any(
            isinstance(d, dict) and str(d.get("task_id") or "") == tid and str(d.get("kind") or "") == "receipt"
            for d in dispatches
        )
        if active and ended and not has_receipt:
            end_at = next((e.get("at") for e in events if str(e.get("kind") or "") == "executor_end"), "")
            add("missing_receipt", "high", tid, task.get("title", ""),
                "执行已结束但没有回执/校验记录", "Execution ended without a receipt or verification record",
                "补跑项目内允许的验收检查，或让执行者提交回执。", "Run the project's allowlisted check or request a receipt.",
                str(end_at or task.get("updated_at") or ""))

    for role, entry in (quotas or {}).items():
        pct = _finite((entry or {}).get("remaining_pct") if isinstance(entry, dict) else None)
        if pct is not None and pct < float(thresholds["low_quota_pct"]):
            add("low_quota", "high" if pct < 5 else "medium", "", str(role),
                f"{role} 额度仅剩 {round(pct, 1)}%", f"{role} quota is down to {round(pct, 1)}%",
                "建议等待重置或切换可用中枢；默认不会自动中断或花钱。",
                "Wait for reset or switch to an available hub; nothing is interrupted or purchased automatically.",
                f"{role}:{int(pct)}")

    if isinstance(context, dict):
        models = context.get("models") if isinstance(context.get("models"), dict) else {}
        if not models and context.get("available"):
            models = {str(context.get("model") or "v4"): context}
        for model_id, entry in models.items():
            if not isinstance(entry, dict) or not entry.get("available"):
                continue
            pct = _finite(entry.get("context_pct"))
            if pct is None or pct < float(thresholds["context_alert_pct"]):
                continue
            label = str(entry.get("label") or model_id)
            anomaly = add("context_pressure", "high" if pct >= 95 else "medium", "", f"{label} 上下文",
                f"{label} 当前上下文约 {round(pct, 1)}%，接近窗口上限",
                f"{label} context is about {round(pct, 1)}%, close to the window limit",
                "建议开新会话，并用一键交接摘要带入结论与下一步。",
                "Start a new session and carry over the handoff summary.",
                f"{model_id}:{int(pct // 5) * 5}")
            anomaly["model"] = str(model_id)

    state = _ack_state(Path(data_dir)) if data_dir else {}
    current_dt = current
    visible: list[dict[str, Any]] = []
    for anomaly in raw:
        entry = state.get(anomaly["id"])
        if isinstance(entry, dict):
            if entry.get("status") == "ack":
                continue
            until = _iso(entry.get("until"))
            if entry.get("status") == "ignore" and until and until > current_dt:
                continue
        if reports.get(anomaly.get("task_id") or ""):
            anomaly["project"] = reports[anomaly["task_id"]].get("project")
        visible.append(anomaly)
    severity = {"high": 0, "medium": 1, "low": 2}
    return sorted(visible, key=lambda a: (severity.get(a["severity"], 9), a.get("task_id") or "", a["id"]))


# --------------------------------------------------------------------------- #
# Recommendation
# --------------------------------------------------------------------------- #

def recommend_dispatch(
    payload: dict[str, Any],
    quotas: dict[str, Any],
    settings: dict[str, Any],
    reports: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    title = _safe_text(payload.get("title"), 160)
    text = f"{title} {_safe_text(payload.get('notes'), 400)}".lower()
    track = str(payload.get("track") or "track2")
    files = _nonneg_int(payload.get("files")) or 0
    risk = str(payload.get("risk") or "low").lower()
    if risk not in ("low", "medium", "high"):
        risk = "low"
    high_words = ("migration", "security", "auth", "payment", "deploy", "production", "删除", "迁移", "安全", "支付", "生产", "密钥")
    if any(word in text for word in high_words):
        risk = "high"
    if files >= 12 or track in ("track2", "gate"):
        scale = "large" if files >= 12 else "medium"
    elif files >= 4 or track == "track1":
        scale = "medium"
    else:
        scale = "small"
    base = {"small": 20, "medium": 45, "large": 90}[scale]
    if track == "track0":
        base = min(base, 15)
    estimate_minutes = base + files * 4 + (20 if risk == "high" else 0)
    low_pct = float((settings.get("thresholds") or DEFAULT_SETTINGS["thresholds"])["low_quota_pct"])
    hub = (quotas or {}).get("hub") or {}
    advisor = (quotas or {}).get("advisor") or {}
    hub_pct = _finite(hub.get("remaining_pct"))
    advisor_pct = _finite(advisor.get("remaining_pct"))
    reasons_zh: list[str] = []
    reasons_en: list[str] = []
    if files:
        reasons_zh.append(f"涉及 {files} 个文件")
        reasons_en.append(f"{files} files involved")
    reasons_zh.append({"small": "规模小", "medium": "规模中", "large": "规模大"}[scale] + f" · 风险 {risk}")
    reasons_en.append(f"{scale} scope · {risk} risk")

    wait = False
    if hub_pct is not None and hub_pct < low_pct:
        wait = True
        reasons_zh.append(f"中枢额度仅 {hub_pct:.1f}%")
        reasons_en.append(f"hub quota is only {hub_pct:.1f}%")
    if risk == "high" and advisor_pct is not None and advisor_pct < low_pct:
        wait = True
        reasons_zh.append(f"监工额度仅 {advisor_pct:.1f}%，高风险任务不宜硬上")
        reasons_en.append(f"supervisor quota is only {advisor_pct:.1f}%; high risk should not push through")

    if scale == "small" and risk == "low" and files <= 2:
        source, executor, owner = "codex-direct-edit", "codex", "hub"
        label_zh, label_en = "Codex 直接改", "Codex direct edit"
        reasons_zh.append("单轴小改动，无需额外 DSH 监督开销")
        reasons_en.append("single-axis small change; no extra DSH supervision overhead")
    elif scale == "large" or risk == "high":
        source, executor, owner = "codex", DIRECT_EXECUTOR, "executor"
        label_zh, label_en = "Codex → DSH + 监工", "Codex → DSH + supervisors"
        reasons_zh.append("任务较大或高风险，走 DSH 执行并保留验收回执")
        reasons_en.append("larger/high-risk work runs through DSH with a verification receipt")
    else:
        source, executor, owner = "antigravity", DIRECT_EXECUTOR, "executor"
        label_zh, label_en = "Antigravity → DSH", "Antigravity → DSH"
        reasons_zh.append("中等规模，复用 Neon 中枢和现有监工组")
        reasons_en.append("medium scope; reuse the Neon hub and existing supervisors")
    if wait:
        label_zh = "建议等待或手动确认"
        label_en = "Wait or confirm manually"

    comparison: dict[str, Any] = {"available": False, "reason": "insufficient_reliable_samples"}
    by_source: dict[str, list[int]] = {}
    for report in reports or []:
        report_source = str(report.get("initiator") or "")
        durations = report.get("durations") or {}
        if report_source in ("codex", "antigravity") and durations.get("quality") == "measured" and durations.get("total_ms"):
            by_source.setdefault(report_source, []).append(int(durations["total_ms"]))
    if all(len(v) >= 3 for v in by_source.values()) and len(by_source) == 2:
        comparison = {
            "available": True,
            "samples": {key: len(value) for key, value in by_source.items()},
            "median_total_ms": {key: sorted(value)[len(value) // 2] for key, value in by_source.items()},
        }
    return {
        "ok": True,
        "recommendation": {
            "source": source,
            "executor": executor,
            "owner": owner,
            "hub": "Astra" if source == "codex" else ("Neon" if source == "antigravity" else "Codex local"),
            "label_zh": label_zh,
            "label_en": label_en,
            "scale": scale,
            "risk": risk,
            "estimate_minutes": int(estimate_minutes),
            "reasons_zh": reasons_zh,
            "reasons_en": reasons_en,
            "wait": wait,
            "quota": {
                "hub_remaining_pct": hub_pct,
                "advisor_remaining_pct": advisor_pct,
                "low_quota_pct": low_pct,
            },
            "comparison": comparison,
            "manual_confirmation_required": True,
            "starts_external_client": False,
        },
    }


# --------------------------------------------------------------------------- #
# Auto verification (opt-in, server-side allowlisted checks only)
# --------------------------------------------------------------------------- #

def _attempt_key(task: dict[str, Any], checks: list[str]) -> str:
    last_end = next((e.get("at") for e in reversed(task.get("events") or [])
                     if isinstance(e, dict) and str(e.get("kind") or "") in ("executor_end", "review")), None)
    payload = json.dumps({
        "task_id": task.get("task_id"),
        "rework_count": task.get("rework_count"),
        "last_end": last_end,
        "checks": checks,
    }, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def run_auto_verification(store: Any, *, task_id: str | None = None, force: bool = False) -> dict[str, Any]:
    """Run the project's existing allowlisted check, then accept/rework idempotently.

    The endpoint never accepts commands from the browser and never records a
    supervisor review.  Disabled settings leave all task records untouched.
    """
    from .verify import DEFAULT_ALLOWED_PREFIXES, create_receipt, verify_receipt

    data_dir = Path(store.data_dir)
    settings = load_settings(data_dir)
    automation = settings.get("automation") or {}
    if not automation.get("auto_accept") and not force:
        return {"ok": False, "enabled": False, "error": "automation_disabled", "changed": 0}
    tasks = store.get_tasks()
    candidates = [t for t in tasks if isinstance(t, dict) and (task_id is None or t.get("task_id") == task_id)]
    results: list[dict[str, Any]] = []
    changed = 0
    for task in candidates:
        tid = str(task.get("task_id") or "")
        if not tid or task.get("status") not in ("review", "in_progress", "blocked"):
            continue
        checks = task.get("checks") if isinstance(task.get("checks"), list) else []
        checks = [str(c) for c in checks if str(c).strip()]
        if not checks:
            category = str(task.get("category") or "").strip()
            if category:
                from .acceptance import run_acceptance

                try:
                    outcome = run_acceptance(store, task_id=tid, task_type=category, run_id="api-automation")
                except Exception:
                    results.append({"task_id": tid, "status": "blocked", "source": "task_type_profile",
                                    "reason": "acceptance_exception"})
                    continue
                status = outcome.get("status")
                results.append({
                    "task_id": tid,
                    "status": status,
                    "source": "task_type_profile",
                    "attempt_key": outcome.get("attempt_key"),
                })
                if status in ("passed", "failed", "blocked"):
                    changed += 1
                elif status in ("not_run", "unverified") and task.get("status") == "review":
                    # This category has no acceptance commands configured.
                    # Close it as done-unverified instead of parking it in the
                    # human acceptance queue indefinitely.
                    _close_unverified(store, tid, str(outcome.get("reason") or "no_verification_plan"),
                                      source="task_type_profile")
                    results[-1]["status"] = "unverified"
                    changed += 1
                continue
            if task.get("status") == "review":
                _close_unverified(store, tid, "no_checks", source="no_checks")
                results.append({"task_id": tid, "status": "unverified", "reason": "no_checks"})
                changed += 1
            else:
                results.append({"task_id": tid, "status": "skipped", "reason": "no_checks"})
            continue
        if not all(any(c.startswith(prefix) for prefix in DEFAULT_ALLOWED_PREFIXES) for c in checks):
            results.append({"task_id": tid, "status": "blocked", "reason": "check_not_allowlisted"})
            continue
        workspace = task.get("workspace")
        if not workspace or not Path(workspace).is_dir():
            results.append({"task_id": tid, "status": "blocked", "reason": "workspace_missing"})
            continue
        key = _attempt_key(task, checks)
        previous = task.get("auto_accept") if isinstance(task.get("auto_accept"), dict) else {}
        if previous.get("attempt_key") == key:
            results.append({"task_id": tid, "status": "idempotent", "result": previous.get("status")})
            continue
        receipt_path = data_dir / "auto-receipts" / f"{tid}-{key}.json"
        try:
            receipt = create_receipt(Path(workspace), tid, checks, summary="automated local verification", output_path=receipt_path)
            verification = verify_receipt(receipt_path)
        except Exception:
            verification = {"verdict": "FAIL", "clean_tree_after": False, "results": []}
            receipt = {"snapshot_hash": ""}
        receipt_hash = str(receipt.get("snapshot_hash") or "")
        passed = verification.get("verdict") == "PASS"
        evidence = {
            "verdict": "PASS" if passed else "FAIL",
            "receipt_hash": receipt_hash,
            "checks_count": len(checks),
            "results_ok": all(bool(r.get("ok")) for r in verification.get("results") or []),
            "verified_at": utc_now(),
            "not_supervisor_review": True,
        }
        retries = int(previous.get("retry_count") or 0)
        attempt = {
            "attempt_key": key,
            "status": "passed" if passed else "failed",
            "at": utc_now(),
            "retry_count": retries,
            "evidence": evidence,
            "not_supervisor_review": True,
        }
        if passed:
            attempt["evidence"] = evidence
            store.update_task(tid, status="done", stage="done", progress=100, receipt_verified=True)
            _set_auto_accept(store, tid, attempt)
            store.append_task_event(tid, "report", "程序验收通过（非监工评审）· 已按允许清单执行本地检查")
            changed += 1
            results.append({"task_id": tid, "status": "passed", "receipt_hash": receipt_hash})
        else:
            retries += 1
            attempt["retry_count"] = retries
            limit = int(automation.get("max_retries") or 0)
            can_retry = bool(automation.get("auto_rework")) and retries <= limit
            if can_retry:
                store.update_task(tid, status="in_progress", stage="execute", progress=50,
                                  rework_count=int(task.get("rework_count") or 0) + 1)
                store.append_task_event(tid, "rework", f"自动退回执行 · 重试 {retries}/{limit}")
                attempt["status"] = "rework_requested"
            else:
                store.append_task_event(tid, "report", "自动验收未通过 · 未自动重试")
            _set_auto_accept(store, tid, attempt)
            changed += 1
            results.append({"task_id": tid, "status": attempt["status"], "receipt_hash": receipt_hash})
    return {"ok": True, "enabled": True, "changed": changed, "results": results}


def _close_unverified(store: Any, task_id: str, reason: str, *, source: str) -> None:
    """Close a finished task that has no verification path as done-unverified."""
    store.update_task(task_id, status="done", stage="done", progress=100)
    store.append_task_event(task_id, "report", "无可用验收命令 · 自动标记完成（未验证）")
    _set_auto_accept(store, task_id, {
        "attempt_key": f"unverified:{source}",
        "status": "unverified",
        "at": utc_now(),
        "evidence": {
            "verdict": "UNVERIFIED",
            "reason": reason,
            "not_supervisor_review": True,
        },
        "not_supervisor_review": True,
    })


def _set_auto_accept(store: Any, task_id: str, attempt: dict[str, Any]) -> None:
    with _LOCK:
        tasks = store.get_tasks()
        for task in tasks:
            if task.get("task_id") == task_id:
                history = task.get("auto_accept_history")
                history = history if isinstance(history, list) else []
                history.append(attempt)
                task["auto_accept"] = attempt
                task["auto_accept_history"] = history[-10:]
                task["updated_at"] = utc_now()
                from .config import _atomic_write_json as write_json
                write_json(store.tasks_path, tasks)
                return
