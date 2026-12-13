"""Configurable, zero-shell real Executor dispatcher with state chain & receipt verification."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from .public_progress import bind_turn
import uuid
from pathlib import Path
from typing import Any

from .store import TriBodyStore, utc_now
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

    run_id = f"RUN-{uuid.uuid4().hex[:8].upper()}"
    runs_dir = store.data_dir / "runs"
    runs_dir.mkdir(parents=True, exist_ok=True)
    log_path = runs_dir / f"{run_id}.log"

    # Ensure linked task exists if not provided
    if not task_id:
        task = store.create_task(
            title=prompt.splitlines()[0][:80] or f"Dispatch {executor_name}",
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
    store.upsert_session(run_id, role="executor", label=f"{executor_name}: {prompt.splitlines()[0][:48]}", status="running", task_id=task_id)
    store.record_dispatch(
        source="hub",
        target="executor",
        kind="dispatch",
        status="active",
        summary=f"[{run_id}] {prompt.splitlines()[0][:90]}",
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
        combined = f"--- STDOUT ---\n{proc.stdout}\n--- STDERR ---\n{proc.stderr}\n"
        log_body = _truncate_bytes(combined, max_log)
        final_state = "done_unverified" if proc.returncode == 0 else "failed"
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
