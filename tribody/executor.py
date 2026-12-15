"""Configurable, zero-shell real Executor dispatcher with state chain & receipt verification."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
from .public_progress import bind_turn
import uuid
from pathlib import Path
from typing import Any

from .store import TriBodyStore, utc_now
from .titles import title_from_brief
from .task_scope import DIRECT_EXECUTOR, normalize_initiator
from .verify import create_receipt, verify_receipt
from .practical import record_cost_event, run_auto_verification, load_settings
from .acceptance import (
    load_supervision,
    record_legacy_acceptance,
    resolve_verification_plan,
    run_acceptance,
)
from .usage import bind_run_session, refresh_usage, snapshot_sessions
from .repair import repair_brief, decide_repair, record_repair_blocked, record_repair_started
from .codex_context import collect_codex_context
from .config import _atomic_write_json, repo_root

DEFAULT_EXECUTOR_CFG: dict[str, Any] = {
    "command": ["codex", "exec", "{prompt}"],
    "timeout_seconds": 600,
    "max_log_bytes": 16384,
}


def resolve_executor_argv(config: dict[str, Any], executor_name: str, prompt: str) -> list[str]:
    executors = config.get("executors", {})
    spec = executors.get(executor_name) or DEFAULT_EXECUTOR_CFG
    template = spec.get("command")
    if not isinstance(template, list) or not template:
        raise ValueError(f"Invalid executor command template for '{executor_name}'")
    return [str(part).replace("{prompt}", prompt) for part in template]


def _truncate_bytes(text: str, max_bytes: int) -> str:
    raw = text.encode("utf-8", errors="replace")
    if len(raw) <= max_bytes:
        return text
    return raw[-max_bytes:].decode("utf-8", errors="replace")


def looks_like_event_stream(text: str) -> bool:
    """True when an executor emitted newline-delimited `{"type": ...}` events."""
    for line in (text or "").splitlines():
        line = line.strip()
        if line:
            return line.startswith('{"type"') or line.startswith('{"type":')
    return False


_PHASE_LABELS = {
    "turn_start": "开始一轮",
    "turn_end": "本轮结束",
    "step_start": "开始一步",
    "step_end": "完成一步",
}

# Human words for the tools DSH actually exposes in its event stream.
_TOOL_ACTIONS = {
    "read": "读取文件",
    "read_file": "读取文件",
    "write": "写入文件",
    "write_file": "写入文件",
    "edit": "修改文件",
    "edit_file": "修改文件",
    "apply_patch": "修改文件",
    "pwsh": "运行命令",
    "powershell": "运行命令",
    "bash": "运行命令",
    "shell": "运行命令",
    "run_shell": "运行命令",
    "grep": "搜索内容",
    "glob": "查找文件",
    "list": "查看目录",
    "todo_write": "更新计划",
    "job_output": "查看后台任务",
    "web_search": "搜索网页",
    "web_fetch": "读取网页",
}


def _tool_action(name: Any) -> str:
    raw = str(name or "").strip()
    return _TOOL_ACTIONS.get(raw.lower(), raw or "工具")


def _tool_input_hint(input_obj: Any) -> str:
    """One short, safe hint (path/command/pattern) from a tool call's input."""
    if not isinstance(input_obj, dict):
        return ""
    for key in ("path", "file_path", "filePath", "file", "command", "cmd",
                "pattern", "query", "url", "task", "prompt"):
        value = input_obj.get(key)
        if isinstance(value, str) and value.strip():
            text = " ".join(value.split())
            return f"{key}={text[:50]}{'…' if len(text) > 50 else ''}"
    return ""


def _thinking_label(text: str, limit: int = 140) -> str:
    flat = " ".join(str(text or "").split())
    return flat[:limit] + ("…" if len(flat) > limit else "")


def parse_event_stream(text: str, limit: int = 400,
                       tool_names: dict[str, str] | None = None) -> list[dict[str, Any]]:
    """Normalise a DSH `headless --json` stream into small trace entries.

    ``tool_names`` lets a streaming caller carry call-id -> tool name across
    lines, so a ``tool_result`` can be labelled with the tool that produced it.
    """
    out: list[dict[str, Any]] = []
    if tool_names is None:
        tool_names = {}
    for raw in (text or "").splitlines():
        raw = raw.strip()
        if not raw.startswith("{"):
            continue
        try:
            obj = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        kind = str(obj.get("type") or "")
        entry: dict[str, Any] = {"kind": kind}
        if kind == "session":
            entry["label"] = "会话建立"
        elif kind == "status":
            phase = str(obj.get("phase") or "")
            entry["phase"] = phase
            entry["label"] = _PHASE_LABELS.get(phase, phase or "状态")
            turn_no = obj.get("turn")
            step_no = obj.get("step")
            if turn_no:
                entry["turn"] = turn_no
            if step_no:
                entry["step"] = step_no
            if phase == "turn_start" and turn_no:
                entry["label"] = f"开始第 {turn_no} 轮"
            elif phase == "step_start" and step_no:
                entry["label"] = f"开始第 {step_no} 步"
            elif phase == "step_end" and step_no:
                entry["label"] = f"第 {step_no} 步完成"
            usage = obj.get("usage")
            if isinstance(usage, dict) and usage.get("totalTokens"):
                entry["tokens"] = usage.get("totalTokens")
                entry["label"] = f"{entry['label']} · {int(usage['totalTokens'])} tok"
        elif kind == "text":
            body = str(obj.get("text") or "").strip()
            if not body:
                continue
            entry["label"] = body[:240]
            entry["text"] = body[:4000]
        elif kind == "thinking":
            body = str(obj.get("text") or "").strip()
            if not body:
                continue
            entry["label"] = _thinking_label(body)
            entry["text"] = body[:4000]
        elif kind == "tool_call":
            name = str(obj.get("tool") or obj.get("name") or obj.get("tool_name") or "tool")
            call_id = str(obj.get("callId") or obj.get("call_id") or "")
            if call_id:
                tool_names[call_id] = name
            hint = _tool_input_hint(obj.get("input"))
            entry["tool"] = name
            action = _tool_action(name)
            entry["label"] = f"调用{action}" + (f" · {hint}" if hint else "")
        elif kind == "tool_result":
            call_id = str(obj.get("callId") or obj.get("call_id") or "")
            name = tool_names.get(call_id) or str(obj.get("tool") or "工具")
            failed = str(obj.get("status") or "").lower() == "error" or bool(obj.get("error"))
            entry["tool"] = name
            entry["status"] = "error" if failed else "completed"
            result = " ".join(str(obj.get("result") or "").split())
            entry["label"] = f"{_tool_action(name)} {'失败' if failed else '完成'}"
            if result:
                entry["detail"] = result[:200]
        elif kind == "tool":
            name = str(obj.get("name") or obj.get("tool") or "tool")
            entry["tool"] = name
            entry["label"] = f"调用{_tool_action(name)}"
        elif kind == "final":
            entry["label"] = "交付完成"
            entry["text"] = str(obj.get("text") or "")[:4000]
        else:
            entry["label"] = str(obj.get("text") or kind or "事件")[:240]
        out.append(entry)
    return out[-limit:]


def render_event_stream(events: list[dict[str, Any]]) -> str:
    lines = []
    for ev in events:
        label = ev.get("label") or ev.get("kind")
        lines.append(f"- [{ev.get('kind')}] {label}")
    return "\n".join(lines)


def parse_event_line(raw: str, tool_names: dict[str, str] | None = None) -> dict[str, Any] | None:
    """Parse one NDJSON line into a trace entry, or None when it is not an event."""
    raw = (raw or "").strip()
    if not raw.startswith("{"):
        return None
    try:
        obj = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(obj, dict) or not obj.get("type"):
        return None
    entries = parse_event_stream(raw, limit=1, tool_names=tool_names)
    return entries[0] if entries else None


def open_events_file(events_path: Path, *, run_id: str, task_id: str, executor: str):
    """Create the trace file with a metadata header and return the open handle."""
    fh = events_path.open("w", encoding="utf-8")
    fh.write(json.dumps({
        "kind": "meta",
        "run_id": run_id,
        "task_id": task_id,
        "executor": executor,
        "at": utc_now(),
    }, ensure_ascii=False) + "\n")
    fh.flush()
    return fh


def latest_run_trace(data_dir: Path, limit: int = 30) -> dict[str, Any] | None:
    """Newest run trace, suitable for the cockpit's live executor stream."""
    runs_dir = data_dir / "runs"
    try:
        files = sorted(
            runs_dir.glob("*.events.jsonl"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
    except OSError:
        return None
    if not files:
        return None
    path = files[0]
    meta: dict[str, Any] = {}
    events: list[dict[str, Any]] = []
    try:
        with path.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(obj, dict):
                    continue
                if obj.get("kind") == "meta":
                    meta = obj
                else:
                    events.append(obj)
    except OSError:
        return None
    running = not _log_is_final(path)
    return {
        "run_id": meta.get("run_id") or path.stem.split(".")[0],
        "task_id": meta.get("task_id") or "",
        "executor": meta.get("executor") or "",
        "started_at": meta.get("at") or "",
        "age_seconds": max(0, int(time.time() - path.stat().st_mtime)),
        "active": running,
        "events": events[-limit:],
    }


def _log_is_final(events_path: Path) -> bool:
    """A trace is finished once its sibling run log exists (written after exit)."""
    name = events_path.name.replace(".events.jsonl", ".log")
    return (events_path.parent / name).exists()


def _write_events(runs_dir: Path, run_id: str, events: list[dict[str, Any]], *,
                  task_id: str = "", executor: str = "") -> Path:
    path = runs_dir / f"{run_id}.events.jsonl"
    fh = open_events_file(path, run_id=run_id, task_id=task_id, executor=executor)
    try:
        for ev in events:
            fh.write(json.dumps(ev, ensure_ascii=False) + "\n")
    finally:
        fh.close()
    return path


def _render_run_log(events: list[dict[str, Any]], stderr_text: str) -> str:
    if not events:
        return f"--- STDERR ---\n{stderr_text}\n"
    body = "--- EVENTS ---\n" + render_event_stream(events) + f"\n--- STDERR ---\n{stderr_text}\n"
    final_text = next(
        (str(ev.get("text") or "") for ev in reversed(events) if ev.get("kind") == "final"),
        "",
    )
    if final_text:
        body += f"\n--- FINAL ---\n{final_text}\n"
    return body


def _run_event_stream(run_argv: list[str], env: dict[str, str], workspace: Path, eff_timeout: int,
                      events_path: Path, *, run_id: str, task_id: str, executor: str,
                      stdin_text: str | None = None) -> tuple[int | None, list[dict[str, Any]], str, bool]:
    """Run the executor while streaming its NDJSON events to disk as they arrive."""
    events: list[dict[str, Any]] = []
    stderr_chunks: list[str] = []
    timed_out = False
    fh = open_events_file(events_path, run_id=run_id, task_id=task_id, executor=executor)
    proc = subprocess.Popen(
        run_argv,
        cwd=str(workspace),
        env=env,
        stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )

    def _drain_stderr() -> None:
        try:
            for line in proc.stderr:
                stderr_chunks.append(line)
        except (ValueError, OSError):
            pass

    def _kill() -> None:
        nonlocal timed_out
        timed_out = True
        try:
            if os.name == "nt":
                # The launcher is usually a .cmd wrapper: proc.kill() only ends
                # cmd.exe, while the dsh node child keeps running and holds the
                # stdout pipe open, so the timeout would never actually stop
                # the work. Kill the whole process tree instead.
                subprocess.run(
                    ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
            else:
                proc.kill()
        except OSError:
            pass

    threading.Thread(target=_drain_stderr, daemon=True).start()
    watchdog = threading.Timer(eff_timeout, _kill)
    watchdog.start()
    try:
        if stdin_text is not None and proc.stdin is not None:
            try:
                proc.stdin.write(stdin_text)
                proc.stdin.close()
            except OSError:
                pass
        tool_names: dict[str, str] = {}
        for line in proc.stdout:
            entry = parse_event_line(line, tool_names)
            if entry is None:
                if line.strip():
                    stderr_chunks.append(line)
                continue
            events.append(entry)
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
            fh.flush()
        try:
            proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            _kill()
    finally:
        watchdog.cancel()
        fh.close()
        try:
            proc.stdout.close()
        except (OSError, ValueError):
            pass
    return proc.returncode, events, "".join(stderr_chunks), timed_out


def _codex_session_snapshot(store: TriBodyStore) -> dict[str, Any] | None:
    """Capture numeric Codex context only for the real checkout's data dir.

    Tests and custom data directories deliberately return ``None`` so they
    never touch the user's real Codex rollouts.  The returned values are a
    session-global estimate, not a per-task measurement.
    """
    try:
        data_dir = Path(store.data_dir).expanduser().resolve()
        default_data = (repo_root() / "data").resolve()
        if data_dir != default_data or not (data_dir / "dsh-headless.local.yml").is_file():
            return None
        context = collect_codex_context(Path.home())
    except (OSError, RuntimeError, ValueError):
        return None
    if not context.get("available"):
        return None
    return {
        key: context[key]
        for key in (
            "context_tokens", "context_window", "session_cumulative_tokens",
            "input_tokens", "cache_read_tokens", "output_tokens",
            "cache_hit_pct",
        )
        if isinstance(context.get(key), (int, float))
    }


def dispatch_to_executor(
    store: TriBodyStore,
    executor_name: str,
    prompt: str,
    workspace: Path,
    execute: bool = False,
    wait: bool = True,
    timeout: int | None = None,
    task_id: str | None = None,
    verify_commands: list[str] | None = None,
    initiator: str | None = None,
    task_type: str | None = None,
    verify_mode: str = "auto",
    repair_origin: str = "unknown",
    repair_depth: int = 0,
) -> dict[str, Any]:
    """Build or run a configured Executor command without shell=True or credential forwarding.

    Safety defaults:
    - `execute=False` (default): resolves and prints the exact command without spawning anything.
    - `execute=True`: verifies binary on PATH, drives `queued -> running -> done_unverified/failed/timeout`,
      writes bounded run logs under `data/runs/`, and optionally runs SHA-256 `verify_receipt`.
    """
    canonical_initiator = normalize_initiator(initiator)
    if initiator is not None:
        if canonical_initiator is None:
            return {
                "ok": False,
                "state": "invalid_initiator",
                "error": f"Unsupported dispatch initiator: {initiator}",
            }
        if executor_name != DIRECT_EXECUTOR:
            return {
                "ok": False,
                "state": "invalid_initiator",
                "error": "direct initiators require the dsh executor",
            }
    config = store.get_config()
    executors = config.get("executors", {})
    spec = executors.get(executor_name) if isinstance(executors, dict) else None
    if spec is None:
        # Never silently fall back from a missing DSH executor to the Codex
        # template, especially for a task-level Codex -> DSH direct dispatch.
        if executor_name == DIRECT_EXECUTOR or initiator is not None:
            return {
                "ok": False,
                "state": "missing_executor",
                "executor": executor_name,
                "error": f"Executor '{executor_name}' is not configured. Add executors.{executor_name}.command in data/config.json.",
            }
        spec = DEFAULT_EXECUTOR_CFG
    argv = resolve_executor_argv(config, executor_name, prompt)
    # Direct runs need a terminal receipt, even without the optional --wait.
    # Only our local Windows launcher consumes this per-install desktop overlay.
    stdin_prompt = None
    if canonical_initiator:
        wait = True
        launcher = Path(__file__).resolve().parents[1] / "bin" / "dsh-headless.cmd"
        if Path(argv[0]).resolve() == launcher and argv[1:] == [prompt]:
            overlay = store.data_dir / "dsh-headless.local.yml"
            profile_args = ["--patch", str(overlay.resolve())] if overlay.is_file() else []
            # Keep multiline briefs and cmd.exe metacharacters off the command line.
            argv = [argv[0], *profile_args, "--permission-mode", "workspace-write", "-"]
            stdin_prompt = prompt
    eff_timeout = int(timeout if timeout is not None else spec.get("timeout_seconds", 600))
    max_log = int(spec.get("max_log_bytes", 16384))
    workspace = workspace.resolve()

    if not execute:
        return {
            "ok": True,
            "dry_run": True,
            "executor": executor_name,
            **({"initiator": canonical_initiator} if canonical_initiator else {}),
            "workspace": str(workspace),
            "argv": argv,
            "hint": "Dry-run only. Add --run to actually execute this command.",
        }

    binary = shutil.which(argv[0])
    if not binary and Path(argv[0]).suffix.lower() == ".ps1" and Path(argv[0]).is_file():
        binary = str(Path(argv[0]).resolve())
    if not binary:
        return {
            "ok": False,
            "state": "binary_not_found",
            "executor": executor_name,
            "binary": argv[0],
            "error": f"Executable '{argv[0]}' not found in PATH. Install it or update executors.{executor_name}.command in data/config.json.",
        }

    run_argv = [binary, *argv[1:]]
    if Path(binary).suffix.lower() == ".ps1":
        powershell = shutil.which("pwsh") or shutil.which("powershell")
        if not powershell:
            return {"ok": False, "state": "binary_not_found", "binary": "pwsh/powershell",
                    "error": "PowerShell is required to run .ps1 executor scripts."}
        run_argv = [powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", *run_argv]
    # Windows CreateProcess supports .cmd/.bat launchers without shell=True.

    # DSH can stream newline-delimited run events. Ask for them from the real
    # headless launcher so the cockpit can show what the executor is doing
    # (turns, steps, tool calls) while it runs. The reported dry-run template
    # argv stays untouched; only the spawned command gains the flag. A spec may
    # pin the behaviour either way with "event_stream".
    launcher_name = Path(str(argv[0])).name.lower()
    launcher_streams = (
        "dsh-headless" in launcher_name
        or launcher_name in ("dsh", "dsh.exe", "dsh.cmd", "bin.js")
    )
    event_stream = bool(spec["event_stream"]) if "event_stream" in spec else launcher_streams
    if launcher_streams and event_stream and "--json" not in run_argv:
        insert_at = 1
        while insert_at + 1 < len(run_argv) and run_argv[insert_at] in ("--patch", "--profile", "--from-default-profile"):
            insert_at += 2
        run_argv = [*run_argv[:insert_at], "--json", *run_argv[insert_at:]]

    run_id = f"RUN-{uuid.uuid4().hex[:8].upper()}"
    runs_dir = store.data_dir / "runs"
    runs_dir.mkdir(parents=True, exist_ok=True)
    log_path = runs_dir / f"{run_id}.log"

    # Ensure linked task exists if not provided
    if not task_id:
        task = store.create_task(
            title=title_from_brief(prompt, 80) or f"Dispatch {executor_name}",
            owner="executor",
            project=workspace.name,
            track="track2",
            stage="execute",
            progress=35,
            initiator=canonical_initiator,
            executor=executor_name if canonical_initiator else None,
        )
        task_id = task["task_id"]
    else:
        # A reused task must switch to executing before the real run starts,
        # otherwise review/blocked tasks keep showing "delivered 88%" while
        # the executor is actually working.  Dry-runs return before this point.
        store.begin_task_execution(task_id, canonical_initiator, executor_name)

    if canonical_initiator == "codex":
        bind_turn(store.data_dir, task_id)

    # Persist the task's real workspace and optional allowlisted checks so a
    # later, explicitly-enabled acceptance round can reuse them without letting
    # the browser supply commands.
    stored_tasks = store.get_tasks()
    current = next((t for t in stored_tasks if t.get("task_id") == task_id), None)
    if current is not None:
        current["workspace"] = str(workspace)
        if task_type:
            current["category"] = str(task_type)[:40]
        run_ids = current.get("run_ids") if isinstance(current.get("run_ids"), list) else []
        current["run_ids"] = (list(run_ids)[-19:] + [run_id])[-20:]
        if verify_commands:
            current["checks"] = list(verify_commands)[:12]
        _atomic_write_json(store.tasks_path, stored_tasks)

    quota_snapshot = store.get_quotas()
    active_count = sum(1 for t in store.get_tasks() if t.get("status") in ("in_progress", "review"))
    record_cost_event(
        store.data_dir,
        task_id=task_id,
        project=str(current.get("project") if current else workspace.name),
        role="executor",
        kind="snapshot_start",
        source="executor",
        quality="estimated",
        run_id=run_id,
        round_no=int(current.get("rework_count") if current else 0),
        quotas=quota_snapshot,
        active_tasks=active_count,
        codex_session=_codex_session_snapshot(store),
    )

    # State 1: queued -> running
    states = ["queued", "running"]
    store.upsert_session(run_id, role="executor", label=f"{executor_name}: {title_from_brief(prompt, 48) or prompt.splitlines()[0][:48]}", status="running", task_id=task_id)
    store.record_dispatch(
        source="hub",
        target="executor",
        kind="dispatch",
        status="active",
        summary=f"[{run_id}] {title_from_brief(prompt, 90) or prompt.splitlines()[0][:90]}",
        task_id=task_id,
        initiator=canonical_initiator,
    )
    if canonical_initiator:
        store.append_task_event(
            task_id,
            "dispatch",
            f"调度开始 · {canonical_initiator} → DeepSeek",
        )

    session_before = snapshot_sessions(workspace) if wait else {}
    run_started_at = utc_now()
    # Clean environment: do not inject or copy custom tokens; only ensure UTF-8
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    if not wait:
        with log_path.open("w", encoding="utf-8") as log_file:
            proc = subprocess.Popen(
                run_argv,
                cwd=str(workspace),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
        return {
            "ok": True,
            "run_id": run_id,
            "task_id": task_id,
            **({"initiator": canonical_initiator} if canonical_initiator else {}),
            "pid": proc.pid,
            "state": "running",
            "states": states,
            "log_file": f"runs/{log_path.name}",
        }

    returncode: int | None = None
    final_state = "failed"
    log_body = ""
    try:
        if event_stream:
            returncode, events, stderr_text, timed_out = _run_event_stream(
                run_argv,
                env,
                workspace,
                eff_timeout,
                runs_dir / f"{run_id}.events.jsonl",
                run_id=run_id,
                task_id=task_id,
                executor=executor_name,
                stdin_text=stdin_prompt,
            )
        else:
            run_kwargs: dict[str, Any] = {
                "cwd": str(workspace),
                "env": env,
                "capture_output": True,
                "text": True,
                "encoding": "utf-8",
                "errors": "replace",
                "timeout": eff_timeout,
            }
            if stdin_prompt is not None:
                run_kwargs["input"] = stdin_prompt
            else:
                run_kwargs["stdin"] = subprocess.DEVNULL
            proc = subprocess.run(run_argv, **run_kwargs)
            returncode = proc.returncode
            stderr_text = proc.stderr or ""
            timed_out = False
            events = []
            if looks_like_event_stream(proc.stdout or ""):
                events = parse_event_stream(proc.stdout or "")
                _write_events(runs_dir, run_id, events, task_id=task_id, executor=executor_name)
        combined = _render_run_log(events, stderr_text)
        log_body = _truncate_bytes(combined, max_log)
        if timed_out:
            final_state = "timeout"
        else:
            final_state = "done_unverified" if returncode == 0 else "failed"
    except OSError as exc:
        log_body = f"Failed to start executor: {exc}"
        final_state = "failed"
    except subprocess.TimeoutExpired as exc:
        final_state = "timeout"
        out_s = exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err_s = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        log_body = _truncate_bytes(f"TIMEOUT after {eff_timeout}s\n{out_s}\n{err_s}", max_log)

    log_path.write_text(log_body, encoding="utf-8")
    run_ended_at = utc_now()
    states.append(final_state)
    current_after = next((t for t in store.get_tasks() if t.get("task_id") == task_id), None) or current or {}
    rework_at = [
        str(event.get("at") or "")
        for event in (current_after.get("events") or [])
        if isinstance(event, dict) and str(event.get("kind") or "") == "rework"
    ]
    # Classify this specific run: a historical rework_count must not relabel
    # the first (develop) round as rework.
    run_phase = "rework" if any(stamp and stamp <= run_started_at for stamp in rework_at) else "develop"
    record_cost_event(
        store.data_dir,
        task_id=task_id,
        project=str((current or {}).get("project") or workspace.name),
        role="executor",
        kind="snapshot_end",
        source="executor",
        quality="estimated",
        run_id=run_id,
        round_no=int((current or {}).get("rework_count") or 0),
        quotas=store.get_quotas(),
        active_tasks=sum(1 for t in store.get_tasks() if t.get("status") in ("in_progress", "review")),
        codex_session=_codex_session_snapshot(store),
    )
    if canonical_initiator:
        if final_state == "done_unverified":
            store.append_task_event(task_id, "executor_end", "执行结束 · 交付待验收")
        else:
            store.append_task_event(task_id, "executor_end", f"执行结束 · {final_state}")

    # Close active satellite & record receipt / failure back to orbit
    store.upsert_session(run_id, role="executor", label=f"{executor_name} ({final_state})", status="done", task_id=task_id)

    verification: dict[str, Any] | None = None
    receipt_hash: str | None = None
    acceptance: dict[str, Any] | None = None
    if final_state == "done_unverified" and verify_commands:
        task_category = task_type or str(current_after.get("category") or "") or None
        # The old receipt path must obey the same trusted-workspace/allowlist
        # rules as the new task-type acceptance path.  Never create or verify a
        # receipt for a command that would be rejected by run_acceptance().
        plan = resolve_verification_plan(
            store.data_dir,
            task_id=task_id,
            workspace=workspace,
            task_type=task_category,
            explicit_commands=verify_commands,
            mode="explicit",
            run_id=run_id,
        )
        if not plan.get("ok"):
            reason = str(plan.get("reason") or "verification_blocked")
            states.append("verification_blocked")
            store.update_task(
                task_id,
                status="review",
                stage="review",
                progress=88,
                receipt_verified=False,
            )
            store.record_dispatch(
                source="executor",
                target="hub",
                kind="receipt",
                status="blocked",
                summary=f"[{run_id}] Verification blocked: {reason}",
                task_id=task_id,
                initiator=canonical_initiator,
            )
            verification = {
                "verdict": "BLOCKED",
                "reason": reason,
                "results": [],
                "verified_at": utc_now(),
            }
            acceptance = run_acceptance(
                store,
                task_id=task_id,
                task_type=task_category,
                explicit_commands=verify_commands,
                mode="explicit",
                run_id=run_id,
                phase=run_phase,
            )
            acceptance_state = (
                "accepted" if acceptance.get("status") == "passed"
                else ("acceptance_failed" if acceptance.get("status") == "failed" else "acceptance_unverified")
            )
        else:
            receipt_path = runs_dir / f"{run_id}-receipt.json"
            receipt = create_receipt(
                workspace=workspace,
                task_id=task_id,
                commands=verify_commands,
                summary=f"Auto-receipt for {run_id}",
                output_path=receipt_path,
            )
            verification = verify_receipt(receipt_path)
            receipt_hash = receipt["snapshot_hash"]
            passed = verification["verdict"] == "PASS"
            states.append("verified" if passed else "verification_failed")
            store.update_task(
                task_id,
                status="done" if passed else "review",
                stage="done" if passed else "review",
                progress=100 if passed else 88,
                receipt_verified=passed,
            )
            store.record_dispatch(
                source="executor",
                target="hub",
                kind="receipt",
                status="verified" if passed else "failed",
                summary=f"[{run_id}] Receipt {verification['verdict']} ({receipt_hash[:18]})",
                task_id=task_id,
                receipt_hash=receipt_hash,
                initiator=canonical_initiator,
            )
            acceptance = record_legacy_acceptance(
                store,
                task_id=task_id,
                verification=verification,
                run_id=run_id,
                commands=verify_commands,
                receipt_hash=receipt_hash or "",
            )
            acceptance_state = "accepted" if acceptance.get("status") == "passed" else "acceptance_failed"
    else:
        store.update_task(
            task_id,
            status="review" if final_state == "done_unverified" else "blocked",
            stage="review" if final_state == "done_unverified" else "execute",
            progress=88 if final_state == "done_unverified" else 40,
        )
        store.record_dispatch(
            source="executor",
            target="hub",
            kind="receipt",
            status=final_state,
            summary=f"[{run_id}] Executor finished: {final_state}",
            task_id=task_id,
            initiator=canonical_initiator,
        )
        if final_state == "done_unverified":
            acceptance = run_acceptance(
                store,
                task_id=task_id,
                task_type=task_type or str(current_after.get("category") or "") or None,
                mode=verify_mode,
                run_id=run_id,
                phase=run_phase,
            )
            if acceptance.get("status") == "passed":
                acceptance_state = "accepted"
            elif acceptance.get("status") == "failed":
                acceptance_state = "acceptance_failed"
            else:
                acceptance_state = "acceptance_unverified"
        else:
            acceptance_state = None

    # Bind the DSH session only after the run window is known.  Ambiguous
    # windows stay unbound instead of borrowing another task's usage.
    try:
        bind_run_session(
            store,
            task_id=task_id,
            run_id=run_id,
            workspace=workspace,
            before=session_before,
            started_at=run_started_at,
            ended_at=run_ended_at,
            phase=run_phase,
        )
        refresh_usage(store, task_ids=[task_id], backfill=False)
        try:
            from .practical import _read_events, build_task_cost

            latest = next((t for t in store.get_tasks() if t.get("task_id") == task_id), None)
            if latest is not None:
                cost = build_task_cost(latest, _read_events(store.data_dir), store.get_config())
                tokens = cost.get("tokens") if isinstance(cost.get("tokens"), dict) else {}
                used = int(tokens.get("non_cached") or 0) + int(tokens.get("output") or 0)
                if used:
                    tasks = store.get_tasks()
                    for task in tasks:
                        if task.get("task_id") == task_id:
                            task["repair_tokens_used"] = used
                            task["updated_at"] = utc_now()
                            _atomic_write_json(store.tasks_path, tasks)
                            break
        except Exception:
            pass
    except Exception:
        pass

    # Bounded auto-repair: only a failing acceptance with explicit local
    # configuration, and only back to the same task/executor.
    repair_state: dict[str, Any] | None = None
    if acceptance and acceptance.get("status") == "failed" and repair_depth < 6:
        try:
            supervision = load_supervision(store.data_dir)
            config_with_supervision = {
                **store.get_config(),
                "supervision": {"automation": supervision["automation"]},
            }
            decision = decide_repair(
                current_after,
                acceptance,
                load_settings(store.data_dir),
                config_with_supervision,
                store.get_quotas(),
                trigger="hub" if repair_origin == "hub" else ("user" if repair_origin == "user" else "auto"),
                executor_name=executor_name,
            )
            if decision.get("allowed"):
                record_repair_started(store, current_after, acceptance, decision)
                repaired = dispatch_to_executor(
                    store,
                    executor_name,
                    repair_brief(current_after, acceptance, decision),
                    workspace,
                    execute=True,
                    wait=True,
                    timeout=timeout,
                    task_id=task_id,
                    verify_commands=verify_commands,
                    initiator=canonical_initiator,
                    task_type=task_type or str(current_after.get("category") or "") or None,
                    verify_mode=verify_mode,
                    repair_origin="auto",
                    repair_depth=repair_depth + 1,
                )
                repaired["repaired"] = True
                repaired["parent_run_id"] = run_id
                return repaired
            record_repair_blocked(store, current_after, acceptance, decision)
            repair_state = decision
        except Exception:
            repair_state = None

    # ``not_run`` means no local acceptance profile was configured; it is
    # explicitly unverified, not a failed executor run.  Failed/blocked checks
    # do make the dispatch unsuccessful.
    acceptance_ok = acceptance is None or acceptance.get("status") not in ("failed", "blocked")
    ok = (
        final_state == "done_unverified"
        and (verification is None or verification.get("verdict") == "PASS")
        and acceptance_ok
    )
    # Opt-in automatic acceptance/rework: disabled settings leave the task
    # exactly as recorded above.  This never dispatches a paid task again.
    try:
        run_auto_verification(store, task_id=task_id)
    except Exception:
        pass
    return {
        "ok": ok,
        "run_id": run_id,
        "task_id": task_id,
        "executor": executor_name,
        **({"initiator": canonical_initiator} if canonical_initiator else {}),
        "returncode": returncode,
        "state": states[-1],
        "acceptance_state": acceptance_state,
        "states": states,
        "log_file": f"runs/{log_path.name}",
        "verification": verification,
        "acceptance": acceptance,
        "repair": repair_state,
        "at": utc_now(),
    }
