"""Configurable, zero-shell real Executor dispatcher with state chain & receipt verification."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import uuid
from pathlib import Path
from typing import Any

from .store import TriBodyStore, utc_now
from .verify import create_receipt, verify_receipt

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
) -> dict[str, Any]:
    """Build or run a configured Executor command without shell=True or credential forwarding.

    Safety defaults:
    - `execute=False` (default): resolves and prints the exact command without spawning anything.
    - `execute=True`: verifies binary on PATH, drives `queued -> running -> done_unverified/failed/timeout`,
      writes bounded run logs under `data/runs/`, and optionally runs SHA-256 `verify_receipt`.
    """
    config = store.get_config()
    spec = config.get("executors", {}).get(executor_name) or DEFAULT_EXECUTOR_CFG
    argv = resolve_executor_argv(config, executor_name, prompt)
    eff_timeout = int(timeout if timeout is not None else spec.get("timeout_seconds", 600))
    max_log = int(spec.get("max_log_bytes", 16384))
    workspace = workspace.resolve()

    if not execute:
        return {
            "ok": True,
            "dry_run": True,
            "executor": executor_name,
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
            progress=20,
        )
        task_id = task["task_id"]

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
    )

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
            "pid": proc.pid,
            "state": "running",
            "states": states,
            "log_file": f"runs/{log_path.name}",
        }

    returncode: int | None = None
    final_state = "failed"
    log_body = ""
    try:
        proc = subprocess.run(
            run_argv,
            cwd=str(workspace),
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=eff_timeout,
        )
        returncode = proc.returncode
        combined = f"--- STDOUT ---\n{proc.stdout}\n--- STDERR ---\n{proc.stderr}\n"
        log_body = _truncate_bytes(combined, max_log)
        final_state = "done_unverified" if proc.returncode == 0 else "failed"
    except subprocess.TimeoutExpired as exc:
        final_state = "timeout"
        out_s = exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err_s = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        log_body = _truncate_bytes(f"TIMEOUT after {eff_timeout}s\n{out_s}\n{err_s}", max_log)

    log_path.write_text(log_body, encoding="utf-8")
    states.append(final_state)

    # Close active satellite & record receipt / failure back to orbit
    store.upsert_session(run_id, role="executor", label=f"{executor_name} ({final_state})", status="done", task_id=task_id)

    verification: dict[str, Any] | None = None
    receipt_hash: str | None = None
    if final_state == "done_unverified" and verify_commands:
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
        )
    else:
        store.update_task(
            task_id,
            status="review" if final_state == "done_unverified" else "blocked",
            stage="review" if final_state == "done_unverified" else "execute",
            progress=85 if final_state == "done_unverified" else 40,
        )
        store.record_dispatch(
            source="executor",
            target="hub",
            kind="receipt",
            status=final_state,
            summary=f"[{run_id}] Executor finished: {final_state}",
            task_id=task_id,
        )

    ok = (final_state == "done_unverified") and (verification is None or verification.get("verdict") == "PASS")
    return {
        "ok": ok,
        "run_id": run_id,
        "task_id": task_id,
        "executor": executor_name,
        "returncode": returncode,
        "state": states[-1],
        "states": states,
        "log_file": f"runs/{log_path.name}",
        "verification": verification,
        "at": utc_now(),
    }
