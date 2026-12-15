"""Local-only Hub stage messages for the orbit trace.

Two readable sources, both on this machine:

* Codex (Astra): the model's own ``AgentMessage`` commentary rows written to
  ``$CODEX_HOME/sessions/**/rollout-*.jsonl``.  The bound turn's rows already
  extracted by :mod:`tribody.public_progress` win; otherwise the newest
  rollouts are scanned for the current task.
* Antigravity (Neon): per-step ``thinking`` and ``update_focus`` rows in
  ``~/.gemini/antigravity/brain/<session>/.system_generated/logs/transcript.jsonl``.

Only the fields above leave this module.  User prompts, tool arguments and
file contents are used for matching only, never returned or persisted, and the
caller only invokes this for a loopback request in the default data directory
with the local overlay present.
"""

from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any

_FRESH_SECONDS = 180
_MAX_BYTES = 1024 * 1024
_MAX_FILES = 8
_THOUGHT_LIMIT = 240
_FOCUS_LIMIT = 140
_AGY_ROOT_ENV = "ANTIGRAVITY_HOME"
_CODEX_ROOT_ENV = "CODEX_HOME"
_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{3,}")
_CJK = re.compile(r"[\u4e00-\u9fff]{4,}")


def _epoch(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, tz=timezone.utc).isoformat(
        timespec="seconds"
    ).replace("+00:00", "Z")


def _clean(text: Any, limit: int) -> str:
    flat = " ".join(str(text or "").split())
    if len(flat) <= limit:
        return flat
    return flat[:limit].rstrip() + "…"


def _unquote(raw: Any) -> str:
    text = str(raw or "").strip()
    try:
        value = json.loads(text)
        if isinstance(value, str):
            text = value
    except ValueError:
        pass
    return text.strip('"').strip()


def _needles(task: dict[str, Any]) -> list[tuple[str, int]]:
    needles: list[tuple[str, int]] = []
    task_id = str(task.get("task_id") or "").strip()
    if task_id:
        needles.append((task_id, 10))
    project = str(task.get("project") or "").strip()
    if len(project) >= 3:
        needles.append((project, 1))
    title = str(task.get("title") or "")
    for token in _TOKEN.findall(title)[:6]:
        needles.append((token, 2))
    for chunk in _CJK.findall(title)[:2]:
        needles.append((chunk[:4], 3))
    return needles


def _score(text: str, task: dict[str, Any]) -> int:
    lowered = text.lower()
    return sum(weight for needle, weight in _needles(task) if needle.lower() in lowered)


def _tail(path: Path) -> str:
    try:
        size = path.stat().st_size
        with path.open("rb") as fh:
            if size > _MAX_BYTES:
                fh.seek(size - _MAX_BYTES)
            return fh.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


# --------------------------------------------------------------------------- #
# Antigravity (Neon)
# --------------------------------------------------------------------------- #

def _agy_root() -> Path:
    override = os.environ.get(_AGY_ROOT_ENV)
    if override:
        return Path(override).expanduser()
    return Path.home() / ".gemini" / "antigravity"


@lru_cache(maxsize=24)
def _parse_antigravity(path_text: str, size: int) -> tuple[tuple[dict[str, Any], ...], str, str]:
    try:
        path = Path(path_text)
        raw = path.read_text(encoding="utf-8", errors="replace") if size <= _MAX_BYTES else _tail(path)
    except OSError:
        return (), "", ""
    entries: list[dict[str, Any]] = []
    match_parts: list[str] = []
    model = ""
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        kind = obj.get("type")
        if kind == "USER_INPUT":
            match_parts.append(str(obj.get("content") or ""))
            continue
        if kind != "PLANNER_RESPONSE":
            continue
        if obj.get("model"):
            model = str(obj.get("model"))
        at = _epoch(obj.get("created_at"))
        step = obj.get("step_index")
        thinking = str(obj.get("thinking") or "").strip()
        if thinking and at is not None:
            entries.append({
                "at": at, "step": step, "kind": "thinking",
                "text": _clean(thinking, _THOUGHT_LIMIT),
            })
        calls = obj.get("tool_calls") if isinstance(obj.get("tool_calls"), list) else []
        for call in calls:
            if not isinstance(call, dict):
                continue
            match_parts.append(json.dumps(call, ensure_ascii=False))
            if call.get("name") != "update_focus":
                continue
            args = call.get("args") if isinstance(call.get("args"), dict) else {}
            focus = _unquote(args.get("focus"))
            if focus and at is not None:
                entries.append({
                    "at": at, "step": step, "kind": "focus",
                    "text": _clean(focus, _FOCUS_LIMIT),
                })
    return tuple(entries), model, "\n".join(match_parts)


def _antigravity_trace(tasks: list[dict[str, Any]]) -> dict[str, Any] | None:
    brain = _agy_root() / "brain"
    pattern = "*/.system_generated/logs/transcript.jsonl"
    try:
        paths = [
            path for path in brain.glob(pattern)
            if path.is_file()
        ]
    except OSError:
        return None
    paths.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    best: tuple[float, tuple[dict[str, Any], ...], str, dict[str, Any]] | None = None
    for path in paths[:_MAX_FILES]:
        try:
            stat = path.stat()
        except OSError:
            continue
        entries, model, text = _parse_antigravity(str(path), stat.st_size)
        if not entries:
            continue
        # Attribute the conversation to the task it references most strongly;
        # a bare project-name hit is not enough (score floor 2).
        matched: tuple[int, dict[str, Any] | None] = (0, None)
        for task in tasks:
            score = _score(text, task)
            if score > matched[0]:
                matched = (score, task)
        if matched[1] is None or matched[0] < 2:
            continue
        task = matched[1]
        created = _epoch(task.get("created_at"))
        recent = [
            entry for entry in entries
            if created is None or entry["at"] >= created - 3600
        ]
        if not recent:
            continue
        recent.sort(key=lambda entry: (entry["at"], entry.get("step") or 0))
        chosen: list[dict[str, Any]] = []
        for entry in reversed(recent):
            if any(entry["text"] == other["text"] for other in chosen):
                continue
            chosen.append(entry)
            if len(chosen) >= 3:
                break
        chosen.reverse()
        latest = max(entry["at"] for entry in chosen)
        if best is not None and latest <= best[0]:
            continue
        best = (latest, tuple(chosen), model, task)
    if best is None:
        return None
    latest, chosen, model, task = best
    return {
        "available": True,
        "source": "antigravity",
        "model": model,
        "task_id": str(task.get("task_id") or ""),
        "active": (time.time() - latest) <= _FRESH_SECONDS,
        "updated_at": _iso(latest),
        "items": [
            {"kind": entry["kind"], "at": _iso(entry["at"]), "text": entry["text"]}
            for entry in chosen
        ],
    }


# --------------------------------------------------------------------------- #
# Codex (Astra)
# --------------------------------------------------------------------------- #

def _codex_root() -> Path:
    override = os.environ.get(_CODEX_ROOT_ENV)
    return (Path(override).expanduser() if override else Path.home() / ".codex") / "sessions"


@lru_cache(maxsize=24)
def _parse_codex(path_text: str, size: int) -> tuple[tuple[dict[str, Any], ...], str]:
    try:
        path = Path(path_text)
        raw = path.read_text(encoding="utf-8", errors="replace") if size <= _MAX_BYTES else _tail(path)
    except OSError:
        return (), ""
    entries: list[dict[str, Any]] = []
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict) or obj.get("type") != "event_msg":
            continue
        payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else {}
        if payload.get("type") != "item_completed":
            continue
        item = payload.get("item") if isinstance(payload.get("item"), dict) else {}
        if item.get("type") != "AgentMessage" or item.get("phase") != "commentary":
            continue
        parts = item.get("content") if isinstance(item.get("content"), list) else []
        text = "".join(
            part.get("text", "") for part in parts
            if isinstance(part, dict) and isinstance(part.get("text"), str)
        ).strip()
        at = _epoch(obj.get("timestamp"))
        if not text or at is None or text.startswith("::"):
            continue
        entries.append({"at": at, "kind": "commentary", "text": _clean(text, _THOUGHT_LIMIT)})
    return tuple(entries), raw


def _codex_rollout_trace(task: dict[str, Any]) -> dict[str, Any] | None:
    root = _codex_root()
    try:
        files = [path for path in root.glob("*/*/*/rollout-*.jsonl") if path.is_file()]
    except OSError:
        return None
    files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    best: tuple[int, tuple[dict[str, Any], ...]] | None = None
    for path in files[:_MAX_FILES]:
        try:
            stat = path.stat()
        except OSError:
            continue
        entries, text = _parse_codex(str(path), stat.st_size)
        if not entries:
            continue
        score = _score(text, task)
        if score <= 0:
            continue
        if best is None or score > best[0]:
            best = (score, entries)
    if best is None:
        return None
    return _codex_result(best[1], task)


def _codex_result(entries: tuple[dict[str, Any], ...] | list[dict[str, Any]],
                  task: dict[str, Any]) -> dict[str, Any] | None:
    created = _epoch(task.get("created_at"))
    recent = [
        entry for entry in entries
        if created is None or entry["at"] >= created - 3600
    ]
    if not recent:
        return None
    recent.sort(key=lambda entry: entry["at"])
    chosen = recent[-3:]
    latest = chosen[-1]["at"]
    return {
        "available": True,
        "source": "codex",
        "model": "Codex",
        "active": (time.time() - latest) <= _FRESH_SECONDS,
        "updated_at": _iso(latest),
        "items": [
            {"kind": "commentary", "at": _iso(entry["at"]), "text": entry["text"]}
            for entry in chosen
        ],
    }


def _bound_codex_rows(rows: Any) -> tuple[dict[str, Any], ...]:
    out: list[dict[str, Any]] = []
    if not isinstance(rows, list):
        return ()
    for row in rows:
        if not isinstance(row, dict):
            continue
        at = _epoch(row.get("at"))
        text = str(row.get("text") or "").strip()
        if at is None or not text:
            continue
        out.append({"at": at, "kind": "commentary", "text": _clean(text, _THOUGHT_LIMIT)})
    return tuple(sorted(out, key=lambda entry: entry["at"]))


# --------------------------------------------------------------------------- #
# Public entry point
# --------------------------------------------------------------------------- #

def _preferred_source(value: Any) -> str:
    text = str(value or "").lower()
    if "neon" in text or "antigravity" in text or "gemini" in text:
        return "antigravity"
    if "astra" in text or "codex" in text:
        return "codex"
    return ""


def _candidate_tasks(tasks: list[dict[str, Any]], scope: dict[str, Any],
                     preferred: str = "") -> list[dict[str, Any]]:
    hub_initiators = ("antigravity", "neon", "codex")
    by_id = {str(task.get("task_id")): task for task in tasks if isinstance(task, dict)}
    scope_id = str((scope or {}).get("task_id") or "")
    if scope_id and scope_id in by_id:
        task = dict(by_id[scope_id])
        if not task.get("initiator") and scope.get("initiator"):
            task["initiator"] = scope.get("initiator")
        return [task]
    candidates = [
        task for task in tasks
        if isinstance(task, dict)
        and str(task.get("initiator") or "").lower() in hub_initiators
    ]
    if preferred == "codex":
        candidates = [task for task in candidates if str(task.get("initiator") or "").lower() == "codex"]
    elif preferred == "antigravity":
        candidates = [
            task for task in candidates
            if str(task.get("initiator") or "").lower() in ("antigravity", "neon")
        ]
    candidates.sort(key=lambda task: str(task.get("updated_at") or ""), reverse=True)
    return candidates[:6]


def _collect_sources(tasks: list[dict[str, Any]], scope: dict[str, Any],
                     codex_progress: Any) -> dict[str, dict[str, Any]]:
    candidates = _candidate_tasks(tasks, scope)
    sources: dict[str, dict[str, Any]] = {}
    agy_tasks = [
        task for task in candidates
        if str(task.get("initiator") or "").lower() != "codex"
    ]
    if agy_tasks:
        trace = _antigravity_trace(agy_tasks)
        if trace:
            sources["antigravity"] = trace
    for task in candidates:
        if str(task.get("initiator") or "").lower() != "codex":
            continue
        task_id = str(task.get("task_id") or "")
        rows = (codex_progress or {}).get(task_id) if isinstance(codex_progress, dict) else None
        trace = _codex_result(_bound_codex_rows(rows), task) if rows else None
        if trace is None:
            trace = _codex_rollout_trace(task)
        if not trace:
            continue
        trace["task_id"] = task_id
        existing = sources.get("codex")
        if existing is None or str(trace.get("updated_at") or "") > str(existing.get("updated_at") or ""):
            sources["codex"] = trace
    return sources


def latest_hub_trace(
    data_dir: Path,
    tasks: list[dict[str, Any]],
    dispatches: list[dict[str, Any]],
    scope: dict[str, Any],
    codex_progress: Any,
    *,
    allowed: bool = False,
    preferred_provider: str = "",
) -> dict[str, Any] | None:
    """Newest readable Hub stage messages for the current task (or None)."""
    if not allowed:
        return None
    sources = _collect_sources(tasks, scope, codex_progress)
    if not sources:
        return None
    preferred = _preferred_source(preferred_provider)
    if preferred and preferred in sources:
        return sources[preferred]
    return max(sources.values(), key=lambda trace: str(trace.get("updated_at") or ""))


def all_hub_traces(
    data_dir: Path,
    tasks: list[dict[str, Any]],
    dispatches: list[dict[str, Any]],
    scope: dict[str, Any],
    codex_progress: Any,
    *,
    allowed: bool = False,
) -> dict[str, Any] | None:
    """Both Hub sources; the cockpit picks the one matching its model switch."""
    if not allowed:
        return None
    sources = _collect_sources(tasks, scope, codex_progress)
    return {"sources": sources} if sources else None
