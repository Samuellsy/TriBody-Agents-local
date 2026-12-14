"""Precise per-task usage binding for DSH sessions and Codex turns.

Only explicitly bound sessions/turns are read.  DSH ``.jsonl.zstd`` files are
decoded by ``scripts/dsh_usage_reader.cjs`` which returns numeric usage and
turn metadata only; raw transcripts never cross this boundary.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from .config import _atomic_write_json
from .practical import _event_usage, build_task_cost, record_cost_event

BINDINGS_FILE = "usage-bindings.json"
INGESTED_FILE = "usage-ingested.json"
SESSION_FILE_NAMES = ("session.v4.jsonl.zstd", "session.v4.jsonl", "session.jsonl.zstd", "session.jsonl")
MAX_SESSION_FILES = 300
# Run boundaries are recorded in whole seconds.  A session created in the same
# second as the end is still this run's; the next second is a future run.
SESSION_WINDOW_SLACK_MS = 1000


class UsageUnavailable(RuntimeError):
    """A bound source exists but cannot be decoded; callers must leave it unknown."""


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _finite(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _nonneg_int(value: Any) -> int | None:
    number = _finite(value)
    if number is None or number < 0:
        return None
    return int(round(number))


def _iso_ms(value: Any) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        number = float(value)
        if not math.isfinite(number) or number <= 0:
            return None
        return int(number if number > 1e12 else number * 1000)
    try:
        stamp = dt.datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=dt.timezone.utc)
    return int(stamp.timestamp() * 1000)


def _iso_from_ms(value: int | None) -> str | None:
    if value is None:
        return None
    try:
        return dt.datetime.fromtimestamp(value / 1000, tz=dt.timezone.utc).isoformat(
            timespec="seconds"
        ).replace("+00:00", "Z")
    except (OverflowError, OSError, ValueError):
        return None


# --------------------------------------------------------------------------- #
# Bindings
# --------------------------------------------------------------------------- #

def load_bindings(data_dir: Path) -> dict[str, list[dict[str, Any]]]:
    path = Path(data_dir) / BINDINGS_FILE
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    out: dict[str, list[dict[str, Any]]] = {}
    if not isinstance(raw, dict):
        return out
    for task_id, rows in raw.items():
        if not isinstance(rows, list):
            continue
        clean = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            item = {
                key: row.get(key)
                for key in (
                    "provider", "session_id", "path_rel", "run_id", "phase",
                    "start_ms", "end_ms", "quality", "bound_at", "source",
                )
                if row.get(key) is not None
            }
            if item.get("provider") and item.get("quality"):
                clean.append(item)
        if clean:
            out[str(task_id)] = clean[-40:]
    return out


def save_bindings(data_dir: Path, bindings: dict[str, list[dict[str, Any]]]) -> None:
    clean = {key: rows[-40:] for key, rows in bindings.items() if rows}
    _atomic_write_json(Path(data_dir) / BINDINGS_FILE, clean)


def _add_binding(data_dir: Path, task_id: str, binding: dict[str, Any]) -> dict[str, Any]:
    bindings = load_bindings(data_dir)
    rows = bindings.setdefault(task_id, [])
    signature = tuple(
        str(binding.get(key) or "")
        for key in ("provider", "session_id", "path_rel", "run_id", "start_ms", "end_ms")
    )
    for existing in rows:
        if tuple(
            str(existing.get(key) or "")
            for key in ("provider", "session_id", "path_rel", "run_id", "start_ms", "end_ms")
        ) == signature:
            return existing
    binding = {**binding, "bound_at": binding.get("bound_at") or utc_now()}
    rows.append(binding)
    bindings[task_id] = rows[-40:]
    save_bindings(data_dir, bindings)
    return binding


# --------------------------------------------------------------------------- #
# DSH session discovery
# --------------------------------------------------------------------------- #

def dsh_home() -> Path:
    return Path(os.environ.get("DSH_HOME") or (Path.home() / ".dsh")).expanduser()


def encode_workspace(workspace: Path) -> str:
    """Mirror DSH's session-folder encoding for readable paths."""
    text = str(Path(workspace).expanduser().resolve()).rstrip("\\/")
    pieces: list[str] = []
    for char in text:
        if char in (":", "\\", "/"):
            if pieces and pieces[-1] == "-":
                continue
            pieces.append("-")
        elif ord(char) < 128:
            pieces.append(char)
        else:
            pieces.append("~%04X" % ord(char))
    return "--" + "".join(pieces) + "--"


def workspace_session_dir(workspace: Path, home: Path | None = None) -> Path | None:
    root = (Path(home) if home is not None else dsh_home()) / "sessions"
    exact = root / encode_workspace(workspace)
    if exact.is_dir():
        return exact
    try:
        names = list(root.iterdir())
    except OSError:
        return None
    target = exact.name.lower()
    matches = [item for item in names[:500] if item.is_dir() and item.name.lower() == target]
    return matches[0] if len(matches) == 1 else None


def _session_file(directory: Path) -> Path | None:
    for name in SESSION_FILE_NAMES:
        candidate = directory / name
        if candidate.is_file():
            return candidate
    return None


def list_session_files(workspace: Path, home: Path | None = None) -> list[dict[str, Any]]:
    directory = workspace_session_dir(workspace, home)
    if directory is None:
        return []
    rows: list[dict[str, Any]] = []
    try:
        entries = list(directory.iterdir())
    except OSError:
        return []
    for entry in entries[:MAX_SESSION_FILES]:
        candidate = entry if entry.is_file() else _session_file(entry)
        if candidate is None:
            continue
        try:
            stat = candidate.stat()
        except OSError:
            continue
        if not candidate.name.startswith("session") or not (
            candidate.suffix == ".zstd" or candidate.suffix == ".jsonl"
        ):
            continue
        rows.append({
            "path": candidate,
            "path_rel": candidate.relative_to(Path(home) if home is not None else dsh_home()).as_posix(),
            "session_id": entry.name if entry.is_dir() else None,
            "mtime_ns": stat.st_mtime_ns,
            "size": stat.st_size,
        })
    return rows


def snapshot_sessions(workspace: Path, home: Path | None = None) -> dict[str, list[int]]:
    return {
        row["path_rel"]: [int(row["mtime_ns"]), int(row["size"])]
        for row in list_session_files(workspace, home)
    }


def _node_executable() -> str | None:
    found = shutil.which("node")
    if found:
        return found
    candidates = [
        os.environ.get("NODE_EXE"),
        str(Path.home() / ".cache" / "codex-runtimes" / "codex-primary-runtime" / "dependencies" / "node" / "bin" / "node.exe"),
    ]
    for candidate in candidates:
        if candidate and Path(candidate).is_file() and Path(candidate).name.lower().startswith("node"):
            return candidate
    return None


def _read_with_node(path: Path) -> dict[str, Any]:
    node = _node_executable()
    if not node:
        raise UsageUnavailable("missing_node_for_zstd")
    helper = Path(__file__).resolve().parents[1] / "scripts" / "dsh_usage_reader.cjs"
    if not helper.is_file():
        raise UsageUnavailable("missing_dsh_usage_reader")
    try:
        proc = subprocess.run(
            [node, str(helper), str(path)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=45,
            shell=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise UsageUnavailable(f"node_reader_failed:{type(exc).__name__}") from exc
    if proc.returncode != 0:
        raise UsageUnavailable("node_reader_exit")
    try:
        payload = json.loads(proc.stdout)
    except ValueError as exc:
        raise UsageUnavailable("node_reader_bad_json") from exc
    if not isinstance(payload, dict) or not payload.get("ok"):
        raise UsageUnavailable("node_reader_not_ok")
    return payload


def _read_plain(path: Path) -> dict[str, Any]:
    session = {"id": None, "cwd": None, "origin": None, "parentSession": None, "createdAt": None}
    records: list[dict[str, Any]] = []
    turns: dict[int, dict[str, Any]] = {}
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError as exc:
        raise UsageUnavailable("session_read_failed") from exc
    for line in lines:
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        if obj.get("type") == "session":
            session.update({
                "id": obj.get("id"),
                "cwd": obj.get("cwd"),
                "origin": obj.get("origin"),
                "parentSession": obj.get("parentSession"),
                "createdAt": _nonneg_int(obj.get("createdAt")),
            })
            continue
        if obj.get("type") == "turn/start" and isinstance(obj.get("data"), dict):
            turn = _nonneg_int(obj["data"].get("turn"))
            if turn is not None:
                row = turns.setdefault(turn, {"turn": turn, "start": obj.get("time"), "end": None, "calls": 0, "usage": {"input": 0, "cached": 0, "output": 0, "total": 0}})
                row["start"] = obj.get("time") or row["start"]
            continue
        if obj.get("type") == "turn/end" and isinstance(obj.get("data"), dict):
            turn = _nonneg_int(obj["data"].get("turn"))
            if turn is not None:
                row = turns.setdefault(turn, {"turn": turn, "start": None, "end": None, "calls": 0, "usage": {"input": 0, "cached": 0, "output": 0, "total": 0}})
                row["end"] = obj.get("time") or row["end"]
            continue
        if obj.get("type") != "assistant/message" or not isinstance(obj.get("data"), dict):
            continue
        usage = obj["data"].get("usage") if isinstance(obj["data"].get("usage"), dict) else None
        if not usage:
            continue
        parsed = {
            "input": _nonneg_int(usage.get("inputTokens")) or 0,
            "cached": _nonneg_int(usage.get("cacheReadTokens")) or 0,
            "output": _nonneg_int(usage.get("outputTokens")) or 0,
            "total": _nonneg_int(usage.get("totalTokens")) or 0,
        }
        turn = _nonneg_int(obj["data"].get("turn"))
        records.append({
            "type": "assistant/message",
            "seq": _nonneg_int(obj.get("seq")),
            "time": _nonneg_int(obj.get("time")),
            "turn": turn,
            "step": _nonneg_int(obj["data"].get("step")),
            "usage": parsed,
            "model": obj["data"].get("model") if isinstance(obj["data"].get("model"), str) else None,
        })
        if turn is not None:
            row = turns.setdefault(turn, {"turn": turn, "start": None, "end": None, "calls": 0, "usage": {"input": 0, "cached": 0, "output": 0, "total": 0}})
            row["calls"] += 1
            for key in ("input", "cached", "output", "total"):
                row["usage"][key] += parsed[key]
    return {"ok": True, "session": session, "records": records, "turns": sorted(turns.values(), key=lambda r: r["turn"])}


def read_dsh_session(path: Path) -> dict[str, Any]:
    path = Path(path)
    if path.suffix != ".zstd":
        return _read_plain(path)
    return _read_with_node(path)


def _cwd_matches(value: Any, workspace: Path) -> bool:
    if not value:
        return False
    try:
        left = Path(str(value)).expanduser().resolve()
        right = Path(workspace).expanduser().resolve()
    except OSError:
        return False
    if os.name == "nt":
        return str(left).lower() == str(right).lower()
    return left == right


def _session_metadata(session: dict[str, Any], path: Path, path_rel: str) -> dict[str, Any]:
    session_id = session.get("id")
    if not session_id and path.parent.name.startswith("session-"):
        session_id = path.parent.name
    return {
        "session_id": session_id,
        "cwd": session.get("cwd"),
        "origin": session.get("origin"),
        "parent": session.get("parentSession"),
        "path_rel": path_rel,
    }


def detect_run_session(
    task_id: str,
    run_id: str,
    workspace: Path,
    before: dict[str, list[int]],
    started_at: Any,
    ended_at: Any,
    *,
    phase: str = "develop",
    home: Path | None = None,
) -> dict[str, Any]:
    start_ms = _iso_ms(started_at)
    end_ms = _iso_ms(ended_at) or (start_ms + 1 if start_ms is not None else None)
    if start_ms is None or end_ms is None:
        return {"quality": "unknown", "reason": "missing_time_window"}
    candidates: list[dict[str, Any]] = []
    for row in list_session_files(workspace, home):
        previous = before.get(row["path_rel"])
        changed = previous is None or row["mtime_ns"] > int(previous[0])
        if not changed:
            continue
        if row["mtime_ns"] // 1_000_000 < start_ms - 3000:
            continue
        try:
            payload = read_dsh_session(row["path"])
        except UsageUnavailable:
            continue
        session = payload.get("session") if isinstance(payload.get("session"), dict) else {}
        if not _cwd_matches(session.get("cwd"), workspace):
            continue
        created_ms = _iso_ms(session.get("createdAt"))
        if created_ms is not None and created_ms < start_ms - 5000:
            # An older session (for example the parent DSH session) may be
            # touched during the run; it is not this run's transcript.
            continue
        if created_ms is not None and created_ms >= end_ms + SESSION_WINDOW_SLACK_MS:
            # A later run's session is also "new" relative to this start; the
            # end boundary is what keeps it out of this run's candidate set.
            continue
        candidates.append({
            **_session_metadata(session, row["path"], row["path_rel"]),
            "path": row["path"],
            "path_rel": row["path_rel"],
            "mtime_ns": row["mtime_ns"],
            "root": not session.get("parentSession"),
        })
    roots = [item for item in candidates if item.get("root")]
    selected = roots if len(roots) == 1 else (candidates if len(candidates) == 1 else [])
    if len(selected) != 1:
        return {
            "quality": "ambiguous" if candidates else "unknown",
            "reason": "multiple_candidate_sessions" if candidates else "no_candidate_session",
            "candidate_count": len(candidates),
        }
    return {
        "provider": "dsh",
        "session_id": selected[0].get("session_id"),
        "path_rel": selected[0]["path_rel"],
        "run_id": run_id,
        "phase": phase if phase in ("develop", "verify", "rework", "other") else "other",
        "start_ms": start_ms,
        "end_ms": end_ms,
        "quality": "measured",
        "source": "dsh_session_unique_run_window",
        "bound_at": utc_now(),
    }


def bind_run_session(
    store: Any,
    *,
    task_id: str,
    run_id: str,
    workspace: Path,
    before: dict[str, list[int]],
    started_at: Any,
    ended_at: Any,
    phase: str = "develop",
) -> dict[str, Any]:
    binding = detect_run_session(task_id, run_id, workspace, before, started_at, ended_at, phase=phase)
    if binding.get("path_rel"):
        binding = _add_binding(Path(store.data_dir), task_id, binding)
    return binding


# --------------------------------------------------------------------------- #
# Usage aggregation
# --------------------------------------------------------------------------- #

def aggregate_records(records: list[dict[str, Any]], start_ms: int | None, end_ms: int | None) -> dict[str, Any] | None:
    calls = 0
    totals = {"input": 0, "cached": 0, "output": 0, "total": 0}
    turns: set[int] = set()
    for row in records:
        if not isinstance(row, dict) or row.get("type") != "assistant/message":
            continue
        stamp = _nonneg_int(row.get("time"))
        if stamp is None:
            continue
        if start_ms is not None and stamp < start_ms - 1000:
            continue
        if end_ms is not None and stamp > end_ms + 1000:
            continue
        usage = row.get("usage") if isinstance(row.get("usage"), dict) else {}
        input_tokens = _nonneg_int(usage.get("input")) or 0
        cached = _nonneg_int(usage.get("cached")) or 0
        output = _nonneg_int(usage.get("output")) or 0
        total = _nonneg_int(usage.get("total"))
        if total is None:
            total = input_tokens + cached + output
        calls += 1
        totals["input"] += input_tokens
        totals["cached"] += cached
        totals["output"] += output
        totals["total"] += total
        turn = _nonneg_int(row.get("turn"))
        if turn is not None:
            turns.add(turn)
    if not calls:
        return None
    return {**totals, "calls": calls, "turns": sorted(turns)}


def _usage_values(provider: str, agg: dict[str, Any]) -> dict[str, Any]:
    input_tokens = int(agg.get("input") or 0)
    cached = int(agg.get("cached") or 0)
    output = int(agg.get("output") or 0)
    total = int(agg.get("total") or 0)
    non_cached = input_tokens if provider == "dsh" else max(0, input_tokens - cached)
    return {
        # Existing ledger convention: input_tokens is total input (incl. cache).
        "input_tokens": input_tokens + cached if provider == "dsh" else input_tokens,
        "cache_read_tokens": cached,
        "output_tokens": output,
        "total_tokens": total,
        "non_cached_input_tokens": non_cached,
        "model_calls": int(agg.get("calls") or 0),
    }


def _load_ingested(data_dir: Path) -> set[str]:
    try:
        raw = json.loads((Path(data_dir) / INGESTED_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set()
    if isinstance(raw, list):
        return {str(item) for item in raw}
    if isinstance(raw, dict):
        return {str(item) for item in raw.get("keys") or []}
    return set()


def _save_ingested(data_dir: Path, keys: set[str]) -> None:
    _atomic_write_json(Path(data_dir) / INGESTED_FILE, {"keys": sorted(keys)[-2000:]})


def _ingest(
    store: Any,
    task: dict[str, Any],
    *,
    provider: str,
    agg: dict[str, Any],
    key: str,
    source: str,
    session_id: str,
    run_id: str,
    phase: str,
) -> bool:
    data_dir = Path(store.data_dir)
    ingested = _load_ingested(data_dir)
    if key in ingested:
        return False
    record_cost_event(
        data_dir,
        task_id=str(task.get("task_id") or ""),
        project=str(task.get("project") or "default"),
        role="hub" if provider == "codex" else "executor",
        phase=phase if phase in ("develop", "verify", "rework", "other") else "other",
        kind="usage",
        values=_usage_values(provider, agg),
        source=source,
        quality="measured",
        session_id=session_id,
        run_id=run_id,
        round_no=int(task.get("rework_count") or 0),
        note=f"bound {provider} usage; calls={int(agg.get('calls') or 0)}",
        provider=provider,
        usage_key=key,
    )
    ingested.add(key)
    _save_ingested(data_dir, ingested)
    return True


def _ingest_dsh_bindings(store: Any, tasks: list[dict[str, Any]]) -> int:
    data_dir = Path(store.data_dir)
    bindings = load_bindings(data_dir)
    home = dsh_home()
    cache: dict[str, dict[str, Any]] = {}
    count = 0
    for task in tasks:
        task_id = str(task.get("task_id") or "")
        for binding in bindings.get(task_id, []):
            if binding.get("provider") != "dsh" or binding.get("quality") != "measured":
                continue
            path_rel = str(binding.get("path_rel") or "")
            if not path_rel:
                continue
            path = (home / path_rel).resolve()
            try:
                if not path.is_relative_to(home.resolve()) or not path.is_file():
                    continue
            except (OSError, ValueError):
                continue
            if path_rel not in cache:
                try:
                    cache[path_rel] = read_dsh_session(path)
                except UsageUnavailable:
                    cache[path_rel] = {}
            payload = cache.get(path_rel) or {}
            records = payload.get("records") if isinstance(payload.get("records"), list) else []
            agg = aggregate_records(records, _nonneg_int(binding.get("start_ms")), _nonneg_int(binding.get("end_ms")))
            if not agg:
                continue
            key = "dsh:" + ":".join([
                task_id,
                str(binding.get("run_id") or ""),
                str(binding.get("session_id") or path_rel),
                str(binding.get("start_ms") or ""),
                str(binding.get("end_ms") or ""),
            ])
            if _ingest(
                store, task, provider="dsh", agg=agg, key=key,
                source="dsh_session_usage", session_id=str(binding.get("session_id") or ""),
                run_id=str(binding.get("run_id") or ""), phase=str(binding.get("phase") or "other"),
            ):
                count += 1
    return count


# --------------------------------------------------------------------------- #
# Codex turn token_count diff
# --------------------------------------------------------------------------- #

def _token_usage(payload: dict[str, Any]) -> dict[str, int] | None:
    info = payload.get("info") if isinstance(payload.get("info"), dict) else {}
    total = info.get("total_token_usage") if isinstance(info.get("total_token_usage"), dict) else None
    if not total:
        return None
    input_tokens = _nonneg_int(total.get("input_tokens"))
    cached = _nonneg_int(total.get("cached_input_tokens"))
    output = _nonneg_int(total.get("output_tokens"))
    combined = _nonneg_int(total.get("total_tokens"))
    if input_tokens is None and cached is None and output is None and combined is None:
        return None
    input_tokens = input_tokens or 0
    cached = cached or 0
    output = output or 0
    return {
        "input": input_tokens,
        "cached": cached,
        "output": output,
        "total": combined if combined is not None else input_tokens + output,
    }


def _turn_id(payload: dict[str, Any]) -> str | None:
    direct = payload.get("turn_id")
    if isinstance(direct, str) and direct:
        return direct
    attribution = payload.get("turn_attribution")
    if isinstance(attribution, dict):
        value = attribution.get("turn_id")
        if isinstance(value, str) and value:
            return value
    return None


def _read_codex_session(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    try:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                if '"token_count"' not in line and '"task_started"' not in line and '"task_complete"' not in line:
                    continue
                if len(line) > 4_000_000:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(obj, dict) or obj.get("type") != "event_msg":
                    continue
                payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else {}
                kind = payload.get("type")
                if kind not in ("token_count", "task_started", "task_complete"):
                    continue
                rows.append({
                    "kind": kind,
                    "ts": _iso_ms(obj.get("timestamp") or obj.get("time")),
                    "turn_id": _turn_id(payload),
                    "usage": _token_usage(payload) if kind == "token_count" else None,
                })
    except OSError:
        return []
    return rows


def codex_turn_usage(path: Path, turn_id: str) -> dict[str, Any] | None:
    rows = _read_codex_session(path)
    start_index = next(
        (index for index, row in enumerate(rows)
         if row["kind"] == "task_started" and row["turn_id"] == turn_id),
        None,
    )
    if start_index is None:
        return None
    end_index = next(
        (index for index in range(start_index + 1, len(rows))
         if rows[index]["kind"] == "task_complete" and rows[index]["turn_id"] == turn_id),
        None,
    )
    if end_index is None:
        return None
    middle = rows[start_index + 1:end_index]
    # A different turn crossing the same event stream makes the diff unsafe.
    if any(
        row["kind"] in ("task_started", "task_complete")
        and row["turn_id"] and row["turn_id"] != turn_id
        for row in middle
    ):
        return None
    in_turn = []
    for row in middle:
        if row["kind"] != "token_count" or row["usage"] is None:
            continue
        if row["turn_id"] and row["turn_id"] != turn_id:
            return None
        in_turn.append(row)
    if not in_turn:
        return None
    before = [
        row for row in rows[:start_index]
        if row["kind"] == "token_count" and row["usage"] is not None
    ]
    if not before:
        # No baseline means the cumulative totals cannot be differenced; do not
        # pretend a zero baseline is exact.
        return None
    baseline = before[-1]["usage"]
    final = in_turn[-1]["usage"]
    # A reset anywhere between the baseline and the last in-turn event is not a
    # usable diff, even if the final value is larger than the baseline again.
    sequence = [baseline, *(row["usage"] for row in in_turn)]
    for previous, current in zip(sequence, sequence[1:]):
        for key in ("input", "cached", "output", "total"):
            if int(current.get(key) or 0) < int(previous.get(key) or 0):
                return None
    delta = {key: int(final.get(key) or 0) - int(baseline.get(key) or 0) for key in ("input", "cached", "output", "total")}
    if any(value < 0 for value in delta.values()):
        return None
    return {**delta, "calls": len(in_turn)}


def _codex_bindings(data_dir: Path, task_ids: set[str]) -> list[dict[str, Any]]:
    folder = Path(data_dir) / "codex-progress"
    out: list[dict[str, Any]] = []
    try:
        links = list(folder.glob("*.json"))
    except OSError:
        return out
    for link in links[:500]:
        try:
            raw = json.loads(link.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(raw, dict) or str(raw.get("task") or "") not in task_ids:
            continue
        turn = link.stem
        session = str(raw.get("session") or "")
        if not re.fullmatch(r"[a-f0-9-]{36}", turn) or not session.endswith(".jsonl"):
            continue
        out.append({"task_id": str(raw["task"]), "turn_id": turn, "session_rel": session})
    return out


def _ingest_codex(store: Any, tasks: list[dict[str, Any]]) -> tuple[int, int]:
    data_dir = Path(store.data_dir)
    task_map = {str(task.get("task_id") or ""): task for task in tasks}
    root = (Path.home() / ".codex" / "sessions").resolve()
    count = 0
    skipped = 0
    for binding in _codex_bindings(data_dir, set(task_map)):
        path = (root / binding["session_rel"]).resolve()
        try:
            if not path.is_relative_to(root) or not path.is_file() or not path.name.startswith("rollout-"):
                continue
        except (OSError, ValueError):
            continue
        usage = codex_turn_usage(path, binding["turn_id"])
        if not usage:
            # Incomplete turn, missing baseline, crossing or reset: leave it
            # unknown rather than labelling a partial diff as measured.
            skipped += 1
            continue
        task = task_map[binding["task_id"]]
        key = f"codex:{binding['task_id']}:{binding['turn_id']}"
        if _ingest(
            store, task, provider="codex", agg=usage, key=key,
            source="codex_turn_token_count_diff", session_id="",
            run_id="", phase="develop",
        ):
            count += 1
    return count, skipped


# --------------------------------------------------------------------------- #
# Backfill only unique, bounded run windows
# --------------------------------------------------------------------------- #

def _dispatch_run_id(row: dict[str, Any]) -> str:
    match = re.search(r"\[(RUN-[A-Z0-9]+)\]", str(row.get("summary") or ""))
    if match:
        return match.group(1)
    value = row.get("run_id")
    return str(value) if value else ""


def _run_windows(task: dict[str, Any], dispatches: list[dict[str, Any]]) -> list[dict[str, Any]]:
    task_id = str(task.get("task_id") or "")
    events = [event for event in (task.get("events") or []) if isinstance(event, dict)]
    rework_starts = [
        _iso_ms(event.get("at"))
        for event in events
        if str(event.get("kind") or "") == "rework" and _iso_ms(event.get("at")) is not None
    ]
    relevant = [
        row for row in dispatches
        if isinstance(row, dict) and str(row.get("task_id") or "") == task_id
    ]
    # Store.get_dispatches() returns newest first.  Windows are chronological,
    # so sort here instead of trusting the caller's order: otherwise "following"
    # points at the previous round and every receipt is matched backwards.
    task_dispatches = sorted(
        (row for row in relevant if str(row.get("kind") or "") == "dispatch"),
        key=lambda row: (
            _iso_ms(row.get("at")) is None,
            _iso_ms(row.get("at")) or 0,
        ),
    )
    # A receipt carries the same run id as its dispatch and is the authoritative
    # end of that executor round.  Keep the first receipt for each run.
    receipts: dict[str, int] = {}
    for row in relevant:
        if str(row.get("kind") or "") != "receipt":
            continue
        stamp = _iso_ms(row.get("at"))
        run_id = _dispatch_run_id(row)
        if stamp is None or not run_id:
            continue
        if run_id not in receipts or stamp < receipts[run_id]:
            receipts[run_id] = stamp
    end_events = sorted(
        (
            (_iso_ms(event.get("at")), event.get("at"))
            for event in events
            if str(event.get("kind") or "") in ("executor_end", "review", "done")
            and _iso_ms(event.get("at")) is not None
        ),
        key=lambda item: item[0],
    )
    windows: list[dict[str, Any]] = []
    for index, dispatch in enumerate(task_dispatches):
        start = dispatch.get("at")
        start_ms = _iso_ms(start)
        run_id = _dispatch_run_id(dispatch)
        following = task_dispatches[index + 1].get("at") if index + 1 < len(task_dispatches) else None
        following_ms = _iso_ms(following)
        receipt_ms = receipts.get(run_id) if run_id else None
        if (
            receipt_ms is not None
            and (start_ms is None or receipt_ms >= start_ms)
            and (following_ms is None or receipt_ms <= following_ms)
        ):
            end = _iso_from_ms(receipt_ms)
        else:
            end_candidates = [
                at for stamp, at in end_events
                if (start_ms is None or stamp >= start_ms)
                and (following_ms is None or stamp <= following_ms)
            ]
            end = end_candidates[0] if end_candidates else None
        open_window = False
        if not end and str(task.get("status") or "") in ("in_progress", "review", "blocked"):
            # An unfinished window must not be bound to a synthetic "now"
            # end: that would permanently ingest a partial slice.
            end = None
            open_window = True
        elif not end and following:
            end = following
        elif not end:
            end = task.get("updated_at")
        if start and (end or open_window):
            phase = "rework" if any(ms <= (start_ms or 0) for ms in rework_starts) else "develop"
            windows.append({
                "run_id": run_id,
                "start": start,
                "end": end,
                "phase": phase,
                "open": open_window,
            })
    return windows[-20:]


def _backfill_task(store: Any, task: dict[str, Any], dispatches: list[dict[str, Any]]) -> int:
    workspace = task.get("workspace")
    if not workspace or not Path(workspace).is_dir():
        return 0
    bindings = load_bindings(Path(store.data_dir))
    existing = {str(row.get("run_id") or "") for row in bindings.get(str(task.get("task_id") or ""), [])}
    seen = set(existing)
    count = 0
    for window in _run_windows(task, dispatches):
        if window.get("open") or not window.get("end"):
            continue
        run_id = str(window.get("run_id") or "")
        if not run_id or run_id in seen:
            continue
        session = detect_run_session(
            str(task.get("task_id") or ""), run_id, Path(workspace),
            {}, window["start"], window["end"], phase=window["phase"],
        )
        if session.get("quality") != "measured" or not session.get("path_rel"):
            continue
        session["source"] = "dsh_session_unique_backfill"
        _add_binding(Path(store.data_dir), str(task.get("task_id") or ""), session)
        seen.add(run_id)
        count += 1
    return count


def refresh_usage(
    store: Any,
    *,
    task_ids: list[str] | None = None,
    backfill: bool = False,
) -> dict[str, Any]:
    tasks = store.get_tasks()
    selected_ids = set(task_ids) if task_ids else None
    tasks = [
        task for task in tasks
        if isinstance(task, dict) and (selected_ids is None or str(task.get("task_id") or "") in selected_ids)
    ]
    warnings: list[str] = []
    backfilled = 0
    bindings = load_bindings(Path(store.data_dir))
    if any(
        str(row.get("path_rel") or "").endswith(".zstd")
        for rows in bindings.values()
        for row in rows
    ) and _node_executable() is None:
        warnings.append("zstd_decoder_missing")
    if backfill:
        dispatches = store.get_dispatches(limit=500)
        for task in tasks:
            try:
                backfilled += _backfill_task(store, task, dispatches)
            except OSError:
                warnings.append("backfill_failed")
    dsh = _ingest_dsh_bindings(store, tasks)
    codex, codex_skipped = _ingest_codex(store, tasks)
    return {
        "ok": True,
        "tasks": len(tasks),
        "dsh_ingested": dsh,
        "codex_ingested": codex,
        "codex_skipped": codex_skipped,
        "backfilled": backfilled,
        "warnings": sorted(set(warnings)),
        "at": utc_now(),
    }


# --------------------------------------------------------------------------- #
# Reporting helpers
# --------------------------------------------------------------------------- #

def _fee(provider: str, agg: dict[str, int], pricing: dict[str, Any]) -> dict[str, Any]:
    rates = pricing.get("rates") if isinstance(pricing.get("rates"), dict) else {}
    rate = rates.get(provider) if isinstance(rates.get(provider), dict) else None
    if rate is None:
        fallback = rates.get("hub" if provider == "codex" else "executor")
        rate = fallback if isinstance(fallback, dict) else None
    currency = str(pricing.get("currency") or "")
    unit = str(pricing.get("unit") or "per_1m_tokens")
    if not isinstance(rate, dict) or unit != "per_1m_tokens" or not currency:
        return {
            "available": False, "currency": currency or None, "amount": None,
            "reason": "rate_not_configured" if not isinstance(rate, dict) else "currency_or_unit_missing",
        }
    try:
        amount = (
            int(agg.get("input") or 0) / 1_000_000 * float(rate["input"])
            + int(agg.get("cached") or 0) / 1_000_000 * float(rate["cache_read"])
            + int(agg.get("output") or 0) / 1_000_000 * float(rate["output"])
        )
    except (KeyError, TypeError, ValueError):
        return {"available": False, "currency": currency, "amount": None, "reason": "rate_incomplete"}
    return {"available": True, "currency": currency, "amount": round(amount, 8), "reason": None}


def _empty_provider(provider: str, pricing: dict[str, Any], quality: str = "unknown") -> dict[str, Any]:
    empty_fee = _fee(provider, {}, pricing)
    if empty_fee.get("available"):
        empty_fee = {"available": False, "currency": empty_fee.get("currency"), "amount": None, "reason": "no_measured_tokens"}
    return {
        "input": None, "cached": None, "output": None, "calls": None,
        "available": False, "quality": quality, "fee": empty_fee,
    }


def task_usage(
    task: dict[str, Any],
    events: list[dict[str, Any]],
    config: dict[str, Any] | None,
    pricing: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Return measured-only provider totals; estimated/unknown never masquerade."""
    task_id = str(task.get("task_id") or "")
    own = [event for event in events if isinstance(event, dict) and str(event.get("task_id") or "") == task_id]
    usage_events = [event for event in own if str(event.get("kind") or "") in ("usage", "report")]
    pricing = pricing or {}
    out: dict[str, Any] = {}
    for provider in ("codex", "dsh"):
        measured = [
            event for event in usage_events
            if str(event.get("quality") or "") == "measured"
            and (
                str(event.get("provider") or "") == provider
                or (
                    not event.get("provider")
                    and (
                        (provider == "codex" and str(event.get("role") or "") == "hub")
                        or (provider == "dsh" and str(event.get("role") or "") == "executor")
                    )
                )
            )
        ]
        if not measured:
            estimated = any(
                str(event.get("quality") or "") == "estimated"
                and (
                    str(event.get("provider") or "") == provider
                    or (
                        not event.get("provider")
                        and (
                            (provider == "codex" and str(event.get("role") or "") == "hub")
                            or (provider == "dsh" and str(event.get("role") or "") == "executor")
                        )
                    )
                )
                for event in usage_events
            )
            out[provider] = _empty_provider(provider, pricing, "estimated" if estimated else "unknown")
            continue
        agg = {"input": 0, "cached": 0, "output": 0, "calls": 0}
        for event in measured:
            usage = _event_usage(event)
            agg["input"] += int(usage.get("non_cached") or 0)
            agg["cached"] += int(usage.get("cache_read") or 0)
            agg["output"] += int(usage.get("output") or 0)
            values = event.get("values") if isinstance(event.get("values"), dict) else {}
            agg["calls"] += int(_nonneg_int(values.get("model_calls")) or 1)
        out[provider] = {
            "input": agg["input"],
            "cached": agg["cached"],
            "output": agg["output"],
            "calls": agg["calls"],
            "available": True,
            "quality": "measured",
            "fee": _fee(provider, agg, pricing),
        }
    cost = build_task_cost(task, own, config)
    out["quota"] = cost.get("quota")
    out["records"] = len(usage_events)
    out["quality"] = "measured" if any(out[p].get("available") for p in ("codex", "dsh")) else (
        "estimated" if any(out[p].get("quality") == "estimated" for p in ("codex", "dsh")) else "unknown"
    )
    return out
