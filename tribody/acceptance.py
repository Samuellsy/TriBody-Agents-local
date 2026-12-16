"""Task-type based, local-only acceptance checks.

The browser never supplies commands.  Commands come from local configuration
(``data/supervision.json``) or from an explicit CLI flag that must still match
the local allowlist.  Checks run with ``shell=False`` inside the task workspace,
and only bounded, sanitized evidence leaves this module.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from .config import _atomic_write_json, load_config, repo_root
from .verify import _build_argv

SAFE_TEXT_LIMIT = 160
DEFAULT_ALLOWED_EXECUTABLES = (
    "python", "python.exe", "python3", "python3.exe", "py", "py.exe",
    "node", "node.exe", "npx", "npx.cmd", "pytest", "pytest.exe",
)
DEFAULT_EXPLICIT_ALLOWLIST = (
    "python -m unittest",
    "python3 -m unittest",
    "py -3 -m unittest",
    "pytest",
    "node tests/browser_acceptance.cjs",
)
SHELL_META = re.compile(r"[|&;<>`]")
_PATCH_LOCK = threading.RLock()

DEFAULT_SUPERVISION: dict[str, Any] = {
    "schema_version": 1,
    "verification": {
        "allowed_workspace_roots": [],
        "allowed_executables": list(DEFAULT_ALLOWED_EXECUTABLES),
        "explicit_allowlist": list(DEFAULT_EXPLICIT_ALLOWLIST),
        "timeout_seconds": 600,
        "max_output_bytes": 4096,
        "default_url": "http://127.0.0.1:8765",
        "task_types": {},
    },
    "pricing": {
        "currency": "",
        "unit": "per_1m_tokens",
        "rates": {},
    },
    "automation": {
        "auto_repair": False,
        "max_repairs": 2,
        "max_repeat_fingerprint": 2,
        "repair_budget_tokens": 200000,
        "repair_requires_checks": True,
        "low_quota_pct": 15,
    },
}


def utc_now() -> str:
    import datetime as dt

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


def _safe_text(value: Any, limit: int = SAFE_TEXT_LIMIT) -> str:
    return " ".join(str(value or "").replace("\r", " ").replace("\n", " ").split())[:limit]


def _deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    out = {key: (value.copy() if isinstance(value, dict) else value) for key, value in base.items()}
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _deep_merge(out[key], value)
        else:
            out[key] = value
    return out


def load_supervision(data_dir: Path) -> dict[str, Any]:
    """Merge safe defaults, data/config.json pricing, and local supervision.json."""
    config = load_config(Path(data_dir))
    merged = _deep_merge(DEFAULT_SUPERVISION, {})
    if isinstance(config.get("pricing"), dict):
        merged["pricing"] = _deep_merge(merged["pricing"], config["pricing"])
    if isinstance(config.get("supervision"), dict):
        merged = _deep_merge(merged, config["supervision"])
    path = Path(data_dir) / "supervision.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            merged = _deep_merge(merged, raw)
    except (OSError, ValueError):
        pass
    return _validate_supervision(merged)


def _validate_supervision(raw: dict[str, Any]) -> dict[str, Any]:
    verification = raw.get("verification") if isinstance(raw.get("verification"), dict) else {}
    pricing = raw.get("pricing") if isinstance(raw.get("pricing"), dict) else {}
    automation = raw.get("automation") if isinstance(raw.get("automation"), dict) else {}
    out: dict[str, Any] = {"schema_version": 1, "verification": {}, "pricing": {}, "automation": {}}

    roots: list[str] = []
    for item in verification.get("allowed_workspace_roots") or []:
        text = str(item or "").strip()
        if text:
            try:
                roots.append(str(Path(text).expanduser().resolve()))
            except OSError:
                continue
    out["verification"]["allowed_workspace_roots"] = roots

    executables = [
        str(item).strip().lower()
        for item in (verification.get("allowed_executables") or DEFAULT_ALLOWED_EXECUTABLES)
        if str(item).strip()
    ]
    out["verification"]["allowed_executables"] = executables or list(DEFAULT_ALLOWED_EXECUTABLES)

    allowlist = [
        " ".join(str(item).split()).lower()
        for item in (verification.get("explicit_allowlist") or DEFAULT_EXPLICIT_ALLOWLIST)
        if str(item).strip()
    ]
    out["verification"]["explicit_allowlist"] = allowlist or list(DEFAULT_EXPLICIT_ALLOWLIST)
    timeout = _finite(verification.get("timeout_seconds"))
    out["verification"]["timeout_seconds"] = int(max(1, min(3600, timeout if timeout is not None else 600)))
    max_output = _nonneg_int(verification.get("max_output_bytes"))
    out["verification"]["max_output_bytes"] = int(max(256, min(65536, max_output if max_output is not None else 4096)))
    out["verification"]["default_url"] = _safe_text(verification.get("default_url"), 300) or "http://127.0.0.1:8765"

    task_types: dict[str, Any] = {}
    raw_types = verification.get("task_types") if isinstance(verification.get("task_types"), dict) else {}
    for key, spec in raw_types.items():
        if not isinstance(spec, dict):
            continue
        commands = []
        for command in spec.get("commands") or []:
            argv = _normalize_command(command)
            if argv:
                commands.append(argv)
        type_timeout = _finite(spec.get("timeout_seconds"))
        task_types[str(key)[:40]] = {
            "commands": commands[:12],
            "timeout_seconds": int(max(1, min(3600, type_timeout if type_timeout is not None else out["verification"]["timeout_seconds"]))),
        }
    out["verification"]["task_types"] = task_types

    currency = _safe_text(pricing.get("currency"), 8)
    unit = _safe_text(pricing.get("unit"), 24) or "per_1m_tokens"
    rates = pricing.get("rates") if isinstance(pricing.get("rates"), dict) else {}
    clean_rates: dict[str, Any] = {}
    for provider, entry in rates.items():
        if not isinstance(entry, dict):
            continue
        clean: dict[str, float] = {}
        for key in ("input", "cache_read", "output"):
            value = _finite(entry.get(key))
            if value is not None and value >= 0:
                clean[key] = value
        if clean:
            clean_rates[str(provider)[:24]] = clean
    out["pricing"] = {"currency": currency, "unit": unit, "rates": clean_rates}

    for key, default in DEFAULT_SUPERVISION["automation"].items():
        if isinstance(default, bool):
            out["automation"][key] = bool(automation.get(key, default))
        else:
            value = _finite(automation.get(key))
            out["automation"][key] = value if value is not None else default
    out["automation"]["max_repairs"] = int(max(0, min(10, out["automation"]["max_repairs"])))
    out["automation"]["max_repeat_fingerprint"] = int(max(1, min(20, out["automation"]["max_repeat_fingerprint"])))
    out["automation"]["repair_budget_tokens"] = int(max(0, out["automation"]["repair_budget_tokens"]))
    out["automation"]["low_quota_pct"] = max(0.0, min(100.0, out["automation"]["low_quota_pct"]))
    return out


def _normalize_command(raw: Any) -> list[str]:
    if isinstance(raw, list):
        argv = [str(part) for part in raw if str(part) != ""]
    elif isinstance(raw, str) and raw.strip():
        argv = _build_argv(raw.strip())
    else:
        return []
    if not argv:
        return []
    for part in argv:
        if "\n" in part or "\r" in part or SHELL_META.search(part):
            return []
    return argv[:40]


def _split_plain_command(raw: Any) -> list[str]:
    """Split a CLI/config command without resolving a Python alias yet.

    Keeping the original first token lets us reject a path-qualified binary
    that merely shares a name with an allowlisted executable before it is
    normalised to ``sys.executable``.
    """
    if isinstance(raw, list):
        argv = [str(part) for part in raw if str(part) != ""]
    elif isinstance(raw, str) and raw.strip():
        try:
            argv = shlex.split(raw.strip(), posix=(os.name != "nt"))
        except ValueError:
            return []
        if os.name == "nt":
            argv = [
                part[1:-1] if len(part) >= 2 and part[0] == part[-1] and part[0] in "\"'" else part
                for part in argv
            ]
    else:
        return []
    if not argv:
        return []
    for part in argv:
        if "\n" in part or "\r" in part or SHELL_META.search(part):
            return []
    return argv[:40]


def _basename_lower(argv: list[str]) -> str:
    first = argv[0].strip().strip('"').strip("'")
    return Path(first).name.lower()


PYTHON_NAME = re.compile(r"^python(?:[0-9]+(?:\.[0-9]+)*)?(?:\.exe)?$")
PY_LAUNCHER = re.compile(r"^py(?:\.exe)?$")


def _has_path_part(token: str) -> bool:
    text = str(token or "").strip().strip('"').strip("'")
    return bool(
        re.match(r"^[A-Za-z]:[\\/]", text)
        or text.startswith(("/", "\\"))
        or "/" in text
        or "\\" in text
    )


def _same_path(left: str | Path, right: str | Path) -> bool:
    try:
        return os.path.normcase(str(Path(left).resolve())) == os.path.normcase(str(Path(right).resolve()))
    except OSError:
        return False


def _canonical_executable(name: str) -> str:
    lowered = str(name or "").strip().lower()
    if PYTHON_NAME.fullmatch(lowered):
        return "python"
    if PY_LAUNCHER.fullmatch(lowered):
        return "py"
    for suffix in (".exe", ".cmd", ".bat"):
        if lowered.endswith(suffix):
            return lowered[: -len(suffix)]
    return lowered


def _executable_allowed(name: str, allowed: list[str]) -> bool:
    wanted = {_canonical_executable(item) for item in allowed if str(item).strip()}
    return _canonical_executable(name) in wanted


def _trusted_executable(argv: list[str], workspace: Path) -> dict[str, Any]:
    """Resolve one configured/CLI executable to a trusted absolute path.

    A path-qualified executable is accepted only when it resolves to the same
    binary that PATH (or ``sys.executable`` for Python) provides.  This stops a
    same-named binary in the workspace or a temp directory from being run via
    ``--verify-cmd`` / ``explicit_commands``.
    """
    token = str(argv[0] if argv else "").strip().strip('"').strip("'")
    if not token:
        return {"name": "", "canonical": "", "argv": [], "reason": "no_command"}
    name = Path(token).name.lower()
    is_python = bool(PYTHON_NAME.fullmatch(name))
    is_py = bool(PY_LAUNCHER.fullmatch(name))
    rest = list(argv[1:])
    if is_py and rest[:1] == ["-3"]:
        rest = rest[1:]

    if _has_path_part(token):
        candidate = Path(token)
        if not candidate.is_absolute():
            candidate = workspace / candidate
        try:
            candidate = candidate.resolve()
        except OSError:
            return {"name": name, "canonical": "", "argv": [], "reason": "executable_path_unresolvable"}
        if is_python or is_py:
            if _same_path(candidate, sys.executable):
                return {"name": name, "canonical": _canonical_executable(name),
                        "argv": [sys.executable, *rest], "reason": ""}
            return {"name": name, "canonical": "", "argv": [], "reason": "executable_path_untrusted"}
        trusted = shutil.which(name)
        if not trusted or not _same_path(candidate, trusted):
            return {"name": name, "canonical": "", "argv": [], "reason": "executable_path_untrusted"}
        return {"name": name, "canonical": _canonical_executable(name),
                "argv": [str(candidate), *rest], "reason": ""}

    if is_python or is_py:
        # The local ``python`` alias is a Windows Store stub; always use the
        # interpreter that is actually running this process.
        return {"name": name, "canonical": _canonical_executable(name),
                "argv": [sys.executable, *rest], "reason": ""}
    trusted = shutil.which(name)
    if not trusted:
        return {"name": name, "canonical": _canonical_executable(name),
                "argv": [], "reason": "executable_not_found"}
    return {"name": name, "canonical": _canonical_executable(name),
            "argv": [trusted, *rest], "reason": ""}


def _command_text(argv: list[str]) -> str:
    return " ".join(argv).strip()


def _sanitize_arg(value: str, workspace: Path | None) -> str:
    text = str(value or "")
    if re.match(r"^[A-Za-z]:[\\/]", text) or text.startswith(("/", "\\")):
        return Path(text).name[:100] or "<path>"
    if workspace is not None:
        text = text.replace(str(workspace), "<workspace>")
    home = str(Path.home())
    text = text.replace(home, "<home>")
    text = re.sub(r"[A-Za-z]:\\[^\s\"']+", lambda m: Path(m.group(0)).name, text)
    return text[:100]


def command_label(argv: list[str], workspace: Path | None = None) -> str:
    parts = [_sanitize_arg(part, workspace) for part in argv[:3]]
    label = " ".join(part for part in parts if part)
    if len(argv) > 3:
        label += " …"
    return label or "check"


def _summary_line(text: str, workspace: Path | None) -> str:
    for line in str(text or "").splitlines():
        clean = _safe_text(line, 220)
        if not clean:
            continue
        return _sanitize_arg(clean, workspace)
    return ""


def _allowed_workspace(workspace: Path, roots: list[str]) -> tuple[bool, str]:
    try:
        resolved = workspace.expanduser().resolve()
    except OSError:
        return False, "workspace_unresolvable"
    if not resolved.is_dir():
        return False, "workspace_missing"
    allowed = [Path(root) for root in roots] if roots else [repo_root().resolve()]
    for root in allowed:
        try:
            if resolved == root.resolve() or resolved.is_relative_to(root.resolve()):
                return True, ""
        except (OSError, ValueError):
            continue
    return False, "workspace_outside_allowed_roots"


def _explicit_allowed(argv: list[str], allowlist: list[str]) -> bool:
    """Match an allowlist entry on a token boundary, never on a bare prefix."""
    normalized = " ".join(str(part) for part in argv).strip().lower()
    for prefix in allowlist:
        if not prefix:
            continue
        if normalized == prefix:
            return True
        if normalized.startswith(prefix) and normalized[len(prefix):len(prefix) + 1] in (" ", "\t"):
            return True
    return False


def _replace_placeholders(argv: list[str], mapping: dict[str, str]) -> list[str]:
    out = []
    for part in argv:
        text = str(part)
        for key, value in mapping.items():
            text = text.replace("{" + key + "}", value)
        out.append(text)
    return out


def resolve_verification_plan(
    data_dir: Path,
    *,
    task_id: str,
    workspace: Path,
    task_type: str | None = None,
    explicit_commands: list[str] | None = None,
    mode: str = "auto",
    run_id: str = "",
    attempt_key: str = "",
) -> dict[str, Any]:
    """Return a safe execution plan, or an explicit not_run/blocked result."""
    settings = load_supervision(Path(data_dir))
    verification = settings["verification"]
    category = _safe_text(task_type, 40) or "general"
    safe_task = re.sub(r"[^A-Za-z0-9_.-]", "_", str(task_id or "task"))[:80] or "task"
    evidence_dir = Path(data_dir) / "supervision" / "evidence" / f"{safe_task}-{attempt_key or 'adhoc'}"
    mapping = {
        "task_id": task_id,
        "run_id": run_id,
        "category": category,
        "workspace": str(workspace),
        "repo": str(repo_root()),
        "url": verification["default_url"],
        "evidence_dir": str(evidence_dir),
    }
    if mode == "none":
        return {
            "ok": False, "status": "not_run", "source": "none",
            "reason": "verification_disabled", "commands": [],
            "timeout_seconds": verification["timeout_seconds"],
            "workspace": str(workspace), "category": category,
            "evidence_dir": str(evidence_dir),
        }
    if mode == "explicit" and not explicit_commands:
        return {
            "ok": False, "status": "blocked", "source": "explicit",
            "reason": "no_explicit_command", "commands": [],
            "timeout_seconds": verification["timeout_seconds"],
            "workspace": str(workspace), "category": category,
            "evidence_dir": str(evidence_dir),
        }

    commands: list[list[str]] = []
    source = "none"
    timeout = verification["timeout_seconds"]
    explicit = list(explicit_commands or [])
    if explicit:
        commands = [_split_plain_command(item) for item in explicit]
        source = "explicit"
        for argv in commands:
            if not argv:
                return {
                    "ok": False, "status": "blocked", "source": "explicit",
                    "reason": "command_not_allowlisted", "commands": [],
                    "timeout_seconds": timeout, "workspace": str(workspace),
                    "category": category, "evidence_dir": str(evidence_dir),
                }
    else:
        spec = verification["task_types"].get(category) or {}
        commands = [list(item) for item in spec.get("commands") or []]
        timeout = int(spec.get("timeout_seconds") or timeout)
        source = "auto_default" if commands else "none"

    if not commands:
        return {
            "ok": False, "status": "not_run", "source": "none",
            "reason": "no_verification_configured", "commands": [],
            "timeout_seconds": timeout, "workspace": str(workspace),
            "category": category, "evidence_dir": str(evidence_dir),
        }

    prepared: list[dict[str, Any]] = []
    for argv in commands:
        if not argv:
            continue
        argv = _replace_placeholders(argv, mapping)
        trusted = _trusted_executable(argv, workspace)
        if trusted.get("reason") in ("executable_path_untrusted", "executable_path_unresolvable"):
            return {
                "ok": False, "status": "blocked", "source": source,
                "reason": trusted["reason"], "commands": [],
                "timeout_seconds": timeout, "workspace": str(workspace),
                "category": category, "evidence_dir": str(evidence_dir),
            }
        if source == "explicit" and not _explicit_allowed(
            [trusted.get("canonical") or argv[0], *argv[1:]],
            verification["explicit_allowlist"],
        ):
            return {
                "ok": False, "status": "blocked", "source": source,
                "reason": "command_not_allowlisted", "commands": [],
                "timeout_seconds": timeout, "workspace": str(workspace),
                "category": category, "evidence_dir": str(evidence_dir),
            }
        if trusted.get("reason"):
            return {
                "ok": False, "status": "blocked", "source": source,
                "reason": trusted["reason"], "commands": [],
                "timeout_seconds": timeout, "workspace": str(workspace),
                "category": category, "evidence_dir": str(evidence_dir),
            }
        if not _executable_allowed(str(trusted.get("name") or ""), verification["allowed_executables"]):
            return {
                "ok": False, "status": "blocked", "source": source,
                "reason": "executable_not_allowlisted", "commands": [],
                "timeout_seconds": timeout, "workspace": str(workspace),
                "category": category, "evidence_dir": str(evidence_dir),
            }
        resolved_argv = list(trusted.get("argv") or [])
        prepared.append({"argv": resolved_argv, "label": command_label(resolved_argv, workspace)})

    allowed, reason = _allowed_workspace(workspace, verification["allowed_workspace_roots"])
    if not allowed:
        return {
            "ok": False, "status": "blocked", "source": source,
            "reason": reason, "commands": [], "timeout_seconds": timeout,
            "workspace": str(workspace), "category": category,
            "evidence_dir": str(evidence_dir),
        }
    if not prepared:
        return {
            "ok": False, "status": "not_run", "source": "none",
            "reason": "no_verification_configured", "commands": [],
            "timeout_seconds": timeout, "workspace": str(workspace),
            "category": category, "evidence_dir": str(evidence_dir),
        }
    return {
        "ok": True, "status": "ready", "source": source,
        "reason": "", "commands": prepared, "timeout_seconds": timeout,
        "max_output_bytes": verification["max_output_bytes"],
        "workspace": str(workspace), "category": category,
        "evidence_dir": str(evidence_dir),
    }


def _artifact_refs(path: Path, data_dir: Path) -> list[str]:
    try:
        return [path.resolve().relative_to(Path(data_dir).resolve()).as_posix()]
    except (OSError, ValueError):
        return [path.name]


def _read_browser_evidence(argv: list[str], data_dir: Path) -> dict[str, Any] | None:
    try:
        index = argv.index("--evidence")
        path = Path(argv[index + 1])
    except (ValueError, IndexError):
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    return {
        "path": path,
        "status": payload.get("status"),
        "passed": _nonneg_int(payload.get("passed")),
        "failed": _nonneg_int(payload.get("failed")),
        "skipped": _nonneg_int(payload.get("skipped")),
        "viewports": len(payload.get("viewports") or []),
        "screenshots": len([
            shot for row in (payload.get("viewports") or [])
            if isinstance(row, dict) for shot in (row.get("screenshots") or {}).values()
        ]),
        "warnings": [str(item)[:160] for item in (payload.get("warnings") or [])][:8],
    }


def _safe_env() -> dict[str, str]:
    """Keep process necessities, drop obvious credentials."""
    env = dict(os.environ)
    for key in list(env):
        upper = key.upper()
        if upper.endswith(("_TOKEN", "_SECRET", "_KEY", "_PASSWORD")) or upper.startswith("AWS_"):
            env.pop(key, None)
    env["PYTHONUTF8"] = "1"
    return env


def _attempt_key(task: dict[str, Any], run_id: str, plan: dict[str, Any]) -> str:
    payload = json.dumps({
        "task_id": task.get("task_id"),
        "run_id": run_id,
        "rework_count": task.get("rework_count"),
        "commands": [item.get("label") for item in plan.get("commands") or []],
        "evidence_dir": plan.get("evidence_dir"),
    }, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def _brief_text(task: dict[str, Any], evidence: dict[str, Any]) -> str:
    checks = evidence.get("checks") or []
    lines = [
        f"# 验收简报 · {task.get('task_id', '')}",
        "",
        f"- 任务：{task.get('title', '')}",
        f"- 结论：{evidence.get('status')}",
        f"- 检查：{evidence.get('passed', 0)} 通过 / {evidence.get('failed', 0)} 失败 / {evidence.get('skipped', 0)} 跳过",
        f"- 来源：{evidence.get('source', '')}",
        f"- 说明：程序验收，不是顾问评审。",
        "",
        "## 检查项",
    ]
    for check in checks:
        lines.append(f"- [{'OK' if check.get('ok') else 'FAIL'}] {check.get('label')} (exit={check.get('exit_code')}) {check.get('summary') or ''}".rstrip())
    if evidence.get("reason"):
        lines.extend(["", f"## 未验原因", str(evidence["reason"])])
    return "\n".join(lines) + "\n"


def _write_private_bundle(
    evidence_dir: Path,
    task: dict[str, Any],
    plan: dict[str, Any],
    evidence: dict[str, Any],
    public: dict[str, Any],
) -> dict[str, str]:
    evidence_dir.mkdir(parents=True, exist_ok=True)
    private = evidence_dir / "acceptance-private.json"
    public_path = evidence_dir / "acceptance.json"
    brief_path = evidence_dir / "brief.md"
    private_payload = {
        "task_id": task.get("task_id"),
        "plan": plan,
        "result": evidence,
        "saved_at": utc_now(),
    }
    try:
        private.write_text(json.dumps(private_payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    except OSError:
        pass
    try:
        public_path.write_text(json.dumps(public, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    except OSError:
        pass
    try:
        brief_path.write_text(_brief_text(task, evidence), encoding="utf-8")
    except OSError:
        pass
    return {
        "private": str(private),
        "public": str(public_path),
        "brief": str(brief_path),
    }


def _patch_task(store: Any, task_id: str, updates: dict[str, Any]) -> dict[str, Any] | None:
    with _PATCH_LOCK:
        tasks = store.get_tasks()
        for task in tasks:
            if task.get("task_id") != task_id:
                continue
            task.update(updates)
            task["updated_at"] = utc_now()
            _atomic_write_json(store.tasks_path, tasks)
            return task
    return None


def _public_evidence(
    status: str,
    source: str,
    checks: list[dict[str, Any]],
    reason: str,
    data_dir: Path,
    browser: dict[str, Any] | None = None,
) -> dict[str, Any]:
    artifacts: list[str] = []
    if browser and isinstance(browser.get("path"), Path):
        artifacts.extend(_artifact_refs(browser["path"], data_dir))
    return {
        "kind": "acceptance",
        "status": status,
        "source": source,
        "reason": reason,
        "checked_at": utc_now(),
        "checks": checks,
        "artifacts": artifacts[:12],
        "browser": {
            key: browser.get(key)
            for key in ("status", "passed", "failed", "skipped", "viewports", "screenshots", "warnings")
        } if browser else None,
        "not_supervisor_review": True,
    }


def run_acceptance(
    store: Any,
    *,
    task_id: str,
    task_type: str | None = None,
    explicit_commands: list[str] | None = None,
    mode: str = "auto",
    run_id: str = "",
    phase: str = "verify",
) -> dict[str, Any]:
    """Resolve, run, persist, and summarize one acceptance attempt."""
    data_dir = Path(store.data_dir)
    tasks = store.get_tasks()
    task = next((item for item in tasks if item.get("task_id") == task_id), None)
    if task is None:
        return {"ok": False, "error": "task_not_found", "task_id": task_id}
    category = _safe_text(task_type or task.get("category"), 40) or "general"
    workspace = Path(
        task.get("workspace")
        or (repo_root() / "data" / "runs" / "_no_workspace")
    )
    plan = resolve_verification_plan(
        data_dir,
        task_id=task_id,
        workspace=workspace,
        task_type=category,
        explicit_commands=explicit_commands,
        mode=mode,
        run_id=run_id,
        attempt_key="",
    )
    attempt = _attempt_key(task, run_id, plan)
    # Re-resolve so evidence_dir carries the stable attempt key.
    plan = resolve_verification_plan(
        data_dir,
        task_id=task_id,
        workspace=workspace,
        task_type=category,
        explicit_commands=explicit_commands,
        mode=mode,
        run_id=run_id,
        attempt_key=attempt,
    )
    evidence_dir = Path(plan.get("evidence_dir") or (data_dir / "supervision" / "evidence" / f"{task_id}-{attempt}"))

    checks: list[dict[str, Any]] = []
    browser: dict[str, Any] | None = None
    passed = failed = skipped = 0
    if not plan.get("ok"):
        status = str(plan.get("status") or "unverified")
        reason = str(plan.get("reason") or "verification_unavailable")
    else:
        for item in plan.get("commands") or []:
            argv = item["argv"]
            label = item.get("label") or command_label(argv, workspace)
            started = time.monotonic()
            spawn_blocked = False
            try:
                proc = subprocess.run(
                    argv,
                    cwd=str(workspace),
                    env=_safe_env(),
                    shell=False,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=int(plan.get("timeout_seconds") or 600),
                )
                output = f"{proc.stdout or ''}\n{proc.stderr or ''}".strip()
                ok = proc.returncode == 0
                returncode: int | None = proc.returncode
            except subprocess.TimeoutExpired:
                output = "timeout"
                ok = False
                returncode = None
            except OSError as exc:
                output = f"spawn_failed: {exc}"
                ok = False
                returncode = None
                spawn_blocked = isinstance(exc, FileNotFoundError)
            duration_ms = int((time.monotonic() - started) * 1000)
            browser = _read_browser_evidence(argv, data_dir) or browser
            max_output = int(plan.get("max_output_bytes") or 4096)
            digest = "sha256:" + hashlib.sha256(output.encode("utf-8", errors="replace")).hexdigest()
            check = {
                "id": f"chk-{len(checks) + 1}",
                "label": label,
                "ok": bool(ok),
                "exit_code": returncode,
                "duration_ms": duration_ms,
                "output_sha256": digest,
                "output_bytes": min(len(output.encode("utf-8", errors="replace")), max_output),
                "summary": _summary_line(output, workspace),
            }
            if returncode == 2 and ((browser or {}).get("status") == "blocked" or "edge_not_found" in output):
                check["blocked"] = True
            if spawn_blocked:
                check["blocked"] = True
            checks.append(check)
            if ok:
                passed += 1
            else:
                failed += 1
        blocked = any(bool(check.get("blocked")) for check in checks)
        status = "passed" if passed and not failed else ("blocked" if blocked else "failed")
        reason = "" if status == "passed" else ("environment_missing" if status == "blocked" else "one_or_more_checks_failed")

    public = _public_evidence(status, str(plan.get("source") or "none"), checks, reason, data_dir, browser)
    public["attempt_key"] = attempt
    public["passed"] = passed
    public["failed"] = failed
    public["skipped"] = skipped
    public["total"] = passed + failed + skipped
    public["ran"] = bool(checks)
    public["evidence_dir"] = _artifact_refs(evidence_dir, data_dir)[0]
    public["brief"] = _artifact_refs(evidence_dir / "brief.md", data_dir)[0]

    result = {
        "ok": status == "passed",
        "task_id": task_id,
        "category": category,
        "status": status,
        "source": public["source"],
        "reason": reason,
        "passed": passed,
        "failed": failed,
        "skipped": skipped,
        "ran": bool(checks),
        "checks": checks,
        "evidence": public,
        "attempt_key": attempt,
        "not_supervisor_review": True,
        "at": utc_now(),
    }
    paths = _write_private_bundle(evidence_dir, task, plan, result, public)
    result["paths"] = paths

    task_acceptance = {**public, "evidence": public}
    history = task.get("acceptance_history") if isinstance(task.get("acceptance_history"), list) else []
    history = list(history)[-9:] + [task_acceptance]
    updates: dict[str, Any] = {
        "category": category,
        "acceptance": task_acceptance,
        "acceptance_history": history[-10:],
        "verification_plan": {
            "source": plan.get("source"),
            "category": category,
            "commands": [item.get("label") for item in plan.get("commands") or []],
            "evidence_dir": public.get("evidence_dir"),
        },
    }
    if status == "passed":
        updates.update(status="done", stage="done", progress=100, receipt_verified=True)
    elif status in ("failed", "not_run", "blocked", "unverified"):
        updates.update(status="review", stage="review", progress=88, receipt_verified=False)
    _patch_task(store, task_id, updates)
    if status == "passed":
        store.append_task_event(task_id, "report", "程序验收通过（非顾问评审）· 本地检查全部通过")
    elif status == "failed":
        store.append_task_event(task_id, "report", f"程序验收未通过 · {failed} 项检查失败")
    else:
        store.append_task_event(task_id, "report", f"程序验收未执行 · {reason}")
    return result


def record_legacy_acceptance(
    store: Any,
    *,
    task_id: str,
    verification: dict[str, Any],
    run_id: str,
    commands: list[str],
    receipt_hash: str = "",
) -> dict[str, Any]:
    """Persist the existing receipt-based check in the new public shape."""
    data_dir = Path(store.data_dir)
    tasks = store.get_tasks()
    task = next((item for item in tasks if item.get("task_id") == task_id), None)
    if task is None:
        return {"ok": False, "error": "task_not_found"}
    results = verification.get("results") if isinstance(verification.get("results"), list) else []
    checks = []
    passed = failed = 0
    for index, row in enumerate(results):
        ok = bool(row.get("ok")) if isinstance(row, dict) else False
        passed += 1 if ok else 0
        failed += 0 if ok else 1
        command = row.get("command") if isinstance(row, dict) else ""
        checks.append({
            "id": f"chk-{index + 1}",
            "label": command_label(_normalize_command(command) or [str(command or "check")], Path(task.get("workspace") or ".")),
            "ok": ok,
            "exit_code": row.get("returncode") if isinstance(row, dict) else None,
            "duration_ms": None,
            "output_sha256": None,
            "summary": "receipt check",
        })
    # Preserve one check row per command, without raw output.
    if not checks:
        for index, command in enumerate(commands):
            checks.append({
                "id": f"chk-{index + 1}",
                "label": command_label(_normalize_command(command) or [command], Path(task.get("workspace") or ".")),
                "ok": verification.get("verdict") == "PASS",
                "exit_code": None,
                "duration_ms": None,
                "output_sha256": None,
                "summary": "receipt check",
            })
            if verification.get("verdict") == "PASS":
                passed += 1
            else:
                failed += 1
    status = "passed" if verification.get("verdict") == "PASS" else "failed"
    attempt = hashlib.sha256(f"{task_id}:{run_id}:{receipt_hash}".encode()).hexdigest()[:16]
    public = _public_evidence(status, "explicit", checks, "" if status == "passed" else "receipt_failed", data_dir)
    public.update({
        "attempt_key": attempt,
        "passed": passed,
        "failed": failed,
        "skipped": 0,
        "total": passed + failed,
        "ran": bool(checks),
        "receipt_hash": receipt_hash or None,
    })
    task_acceptance = {**public, "evidence": public}
    history = task.get("acceptance_history") if isinstance(task.get("acceptance_history"), list) else []
    _patch_task(store, task_id, {
        "acceptance": task_acceptance,
        "acceptance_history": (list(history)[-9:] + [task_acceptance])[-10:],
    })
    return {"ok": status == "passed", "status": status, "passed": passed, "failed": failed, "evidence": public}
