"""Local-only Codex milestones. Bind a task to one explicit turn, never a whole chat."""
from __future__ import annotations

import json
import os
import re
from functools import lru_cache
from pathlib import Path
from threading import RLock

from .config import _atomic_write_json

_lock = RLock()


def _sessions():
    return Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "sessions"


@lru_cache(maxsize=32)
def _index(path: Path, selected: str | None):
    return {"offset": 0, "turn": None, "messages": {}, "identity": None}


def _scan(path: Path, selected=None):
    # Ignore incomplete final lines until the writer finishes. Cache public text only.
    with _lock, path.open("rb") as stream:
        state = _index(path, selected)
        stat = os.fstat(stream.fileno())
        identity = (stat.st_dev, stat.st_ino)
        if state["identity"] != identity or stat.st_size < state["offset"]:
            state.update(offset=0, turn=None, messages={}, identity=identity)
        stream.seek(state["offset"])
        for line in stream:
            if not line.endswith(b"\n"):
                break
            state["offset"] += len(line)
            if b'"task_started"' not in line and not (
                selected and b'"AgentMessage"' in line and selected.encode() in line
            ):
                continue
            try:
                record = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if not isinstance(record, dict) or record.get("type") != "event_msg":
                continue
            event = record.get("payload")
            if not isinstance(event, dict):
                continue
            turn = event.get("turn_id")
            if not isinstance(turn, str) or not turn:
                continue
            if event.get("type") == "task_started":
                state["turn"] = turn
                continue
            item = event.get("item")
            if turn != selected or event.get("type") != "item_completed" or not isinstance(item, dict):
                continue
            if item.get("type") != "AgentMessage" or item.get("phase") != "commentary":
                continue
            parts = item.get("content")
            if not isinstance(parts, list):
                continue
            text = "".join(p["text"] for p in parts if isinstance(p, dict)
                           and p.get("type") == "Text" and isinstance(p.get("text"), str))
            if not text.strip() or text.lstrip().startswith("::"):
                continue
            at = record.get("timestamp")
            if isinstance(at, str):
                state["messages"].setdefault(turn, {})[item.get("id") or at] = {
                    "at": at, "phase": "commentary", "role": "Codex", "text": text,
                }
        return state


def bind_turn(data_dir: Path, task_id: str, turn=None, *, enable=False):
    """Local CLI only. Opt in per installation. Never guess by time or last active task."""
    folder = data_dir / "codex-progress"
    thread = os.environ.get("CODEX_THREAD_ID", "")
    if not (enable or folder.is_dir()) or not re.fullmatch(r"[a-f0-9-]{36}", thread):
        return False
    root = _sessions()
    try:
        path, = root.glob(f"*/*/*/rollout-*-{thread}.jsonl")
        index = _scan(path, turn)
        turn = turn or index["turn"]
        if not turn or not re.fullmatch(r"[a-f0-9-]{36}", turn):
            return False
        if turn != index["turn"] and turn not in index["messages"]:
            return False
        link = folder / f"{turn}.json"
        if link.exists():
            return json.loads(link.read_text(encoding="utf-8"))["task"] == task_id
        _atomic_write_json(link, {"task": task_id, "session": path.relative_to(root).as_posix()})
        return True
    except (OSError, KeyError, ValueError, TypeError):
        return False


def local_progress(data_dir: Path, task_ids: set[str]):
    result = {}
    root = _sessions().resolve()
    for link in (data_dir / "codex-progress").glob("*.json"):
        try:
            binding = json.loads(link.read_text(encoding="utf-8"))
            task = binding["task"]
            if task not in task_ids:
                continue
            path = (root / binding["session"]).resolve()
            if not path.is_relative_to(root) or not path.match("rollout-*.jsonl"):
                continue
            with _lock:
                rows = _scan(path, link.stem)["messages"].get(link.stem, {})
                if rows:
                    result.setdefault(task, []).extend(rows.values())
        except (OSError, KeyError, ValueError, TypeError):
            continue
    return result
