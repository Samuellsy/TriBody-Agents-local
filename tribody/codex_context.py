"""Read-only, bounded numeric Codex context supplement.

The resident Node collector may still be an older build that only publishes the
DeepSeek activity fields.  This module gives the local server a tiny independent
fallback that understands the documented Codex ``event_msg/token_count`` shape:

``payload.info.model_context_window``
``payload.info.last_token_usage.total_tokens``
``payload.info.total_token_usage.{total_tokens,input_tokens,cached_input_tokens,output_tokens}``

Privacy boundaries:

* only ``event_msg`` / ``token_count`` rows are parsed;
* only the numeric fields above and the event timestamp leave this module;
* paths, session identifiers, prompts, messages and every other content field
  are never stored or returned;
* reads a bounded tail of the current user's rollout files, never the whole
  transcript, and never launches an external process;
* the server only calls it for a loopback request in the real checkout's
  default data directory with the local overlay and no demo/custom data.

The current context is an *estimate* derived from the last token-count input
against the event's context window.  Cumulative usage is reported separately
and is never presented as current context occupancy.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import threading
import time
from pathlib import Path
from typing import Any

MAX_TAIL_BYTES = 128 * 1024
MAX_DAYS = 14
MAX_FILES = 200
DEFAULT_CACHE_SECONDS = 15.0

_MODEL = "astra"
_LABEL = "Astra"
_SOURCE = "local_codex_token_count_tail"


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


def _iso(value: Any) -> str | None:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        number = float(value)
        if not math.isfinite(number) or number <= 0:
            return None
        if number < 1e11:
            number *= 1000
        try:
            return dt.datetime.fromtimestamp(number / 1000, tz=dt.timezone.utc).isoformat(
                timespec="seconds"
            ).replace("+00:00", "Z")
        except (OverflowError, OSError, ValueError):
            return None
    try:
        text = str(value).strip()
        if not text:
            return None
        if text.replace(".", "", 1).isdigit():
            return _iso(float(text))
        stamp = dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=dt.timezone.utc)
        return stamp.astimezone(dt.timezone.utc).isoformat(timespec="seconds").replace(
            "+00:00", "Z"
        )
    except (OverflowError, OSError, ValueError):
        return None


def _mapping(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _pick(mapping: dict[str, Any], *keys: str) -> Any:
    for key in keys:
        if key in mapping and mapping[key] is not None:
            return mapping[key]
    return None


def parse_token_count_event(obj: Any) -> dict[str, Any] | None:
    """Extract only documented numeric fields from one token-count event."""
    if not isinstance(obj, dict) or obj.get("type") != "event_msg":
        return None
    payload = _mapping(obj.get("payload"))
    if payload.get("type") != "token_count":
        return None
    timestamp = _iso(obj.get("timestamp") or obj.get("at") or obj.get("time"))
    if not timestamp:
        return None

    info = _mapping(payload.get("info"))
    last = _mapping(info.get("last_token_usage") or info.get("lastTokenUsage"))
    total = _mapping(info.get("total_token_usage") or info.get("totalTokenUsage"))

    context_window = _nonneg_int(_pick(
        info, "model_context_window", "context_window", "modelContextWindow", "contextWindow"
    ))
    context_tokens = _nonneg_int(_pick(last, "total_tokens", "totalTokens"))
    session_total = _nonneg_int(_pick(total, "total_tokens", "totalTokens"))
    input_tokens = _nonneg_int(_pick(total, "input_tokens", "inputTokens"))
    cached_input = _nonneg_int(_pick(total, "cached_input_tokens", "cachedInputTokens"))
    output_tokens = _nonneg_int(_pick(total, "output_tokens", "outputTokens"))

    # A token_count row is useful even when no rate-limit windows are present.
    if not any(
        value is not None
        for value in (
            context_window,
            context_tokens,
            session_total,
            input_tokens,
            cached_input,
            output_tokens,
        )
    ):
        return None

    pct = None
    if context_tokens is not None and context_window:
        pct = round(min(100.0, context_tokens / context_window * 100), 1)
    cache_hit = None
    if cached_input is not None and input_tokens:
        cache_hit = round(min(100.0, cached_input / input_tokens * 100), 1)

    return {
        "model": _MODEL,
        "label": _LABEL,
        "source": _SOURCE,
        "available": True,
        "updated_at": timestamp,
        "context_tokens": context_tokens,
        "context_window": context_window,
        "context_pct": pct,
        # last_token_usage is an input snapshot, not an exact retained-token
        # count; label it as an estimate whenever it is present.
        "context_estimated": True if context_tokens is not None and context_window else None,
        "session_cumulative_tokens": session_total,
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cache_read_tokens": cached_input,
        "cache_hit_pct": cache_hit,
        "state": "unknown",
    }


def _read_tail_text(path: Path, max_bytes: int = MAX_TAIL_BYTES) -> str:
    try:
        stat = path.stat()
        if not stat.st_size or stat.st_size < 0:
            return ""
        start = max(0, stat.st_size - max(0, max_bytes))
        length = stat.st_size - start
        with path.open("rb") as handle:
            handle.seek(start)
            raw = handle.read(length)
    except OSError:
        return ""
    text = raw.decode("utf-8", errors="replace")
    if start > 0:
        newline = text.find("\n")
        text = text[newline + 1 :] if newline >= 0 else ""
    return text


def _session_dirs(home: Path, now: dt.datetime | None = None) -> list[Path]:
    now = now or dt.datetime.now(dt.timezone.utc)
    root = Path(home) / ".codex" / "sessions"
    dirs: list[Path] = []
    seen: set[str] = set()
    for offset in range(MAX_DAYS):
        local_day = (now.astimezone() - dt.timedelta(days=offset)).date()
        utc_day = (now.astimezone(dt.timezone.utc) - dt.timedelta(days=offset)).date()
        for day in (local_day, utc_day):
            candidate = root / f"{day.year:04d}" / f"{day.month:02d}" / f"{day.day:02d}"
            key = str(candidate).lower()
            if key not in seen:
                seen.add(key)
                dirs.append(candidate)
    return dirs


def _rollout_files(home: Path, now: dt.datetime | None = None) -> list[Path]:
    files: list[Path] = []
    for directory in _session_dirs(home, now):
        try:
            names = sorted(directory.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            continue
        for candidate in names:
            if not candidate.is_file() or not candidate.name.lower().startswith("rollout-"):
                continue
            if candidate.suffix.lower() != ".jsonl":
                continue
            files.append(candidate)
            if len(files) >= MAX_FILES:
                return files
    return files


def collect_codex_context(home: Path | None = None, now: dt.datetime | None = None) -> dict[str, Any]:
    """Return the newest token-count numbers; never raw content or paths."""
    home = Path(home) if home is not None else Path.home()
    latest: dict[str, Any] | None = None
    for file in _rollout_files(home, now):
        text = _read_tail_text(file)
        if not text or "token_count" not in text:
            continue
        for line in text.splitlines():
            if not line or "token_count" not in line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            event = parse_token_count_event(obj)
            if event is None:
                continue
            if latest is None or str(event["updated_at"]) > str(latest["updated_at"]):
                latest = event
    if latest is None:
        return {
            "model": _MODEL,
            "label": _LABEL,
            "source": _SOURCE,
            "available": False,
            "reason": "no_token_count",
        }
    stamp = _iso(latest.get("updated_at"))
    if stamp:
        age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(
            stamp.replace("Z", "+00:00")
        )
        latest["state"] = "running" if age.total_seconds() <= 120 else "idle"
    return latest


class CodexContextCache:
    """Single background refresher with a short TTL; requests never block."""

    def __init__(
        self,
        home: Path | None = None,
        ttl_seconds: float = DEFAULT_CACHE_SECONDS,
    ) -> None:
        self.home = Path(home) if home is not None else Path.home()
        self.ttl_seconds = max(10.0, min(30.0, float(ttl_seconds)))
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._value: dict[str, Any] | None = None
        self._refreshed_at = 0.0

    def _stale(self, now: float) -> bool:
        return self._value is None or (now - self._refreshed_at) >= self.ttl_seconds

    def _ensure_refresh(self, now: float) -> None:
        if not self._stale(now):
            return
        if self._thread is not None and self._thread.is_alive():
            return
        thread = threading.Thread(target=self._refresh, name="tribody-astra-context", daemon=True)
        self._thread = thread
        thread.start()

    def _refresh(self) -> None:
        try:
            value = collect_codex_context(self.home)
        except Exception:  # noqa: BLE001 - optional supplement must never break the server
            value = {
                "model": _MODEL,
                "label": _LABEL,
                "source": _SOURCE,
                "available": False,
                "reason": "read_failed",
            }
        with self._lock:
            self._value = value
            self._refreshed_at = time.monotonic()

    def get(self) -> dict[str, Any]:
        """Return the cached value immediately and warm it in the background."""
        now = time.monotonic()
        with self._lock:
            value = self._value
            self._ensure_refresh(now)
        if value is None:
            return {
                "model": _MODEL,
                "label": _LABEL,
                "source": _SOURCE,
                "available": False,
                "reason": "warming",
            }
        return value

    def refresh_now(self) -> dict[str, Any]:
        """Synchronous refresh for tests and explicit warm-up paths only."""
        self._refresh()
        with self._lock:
            return dict(self._value or {})
