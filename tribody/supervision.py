"""Supervision contract: task checks, precise usage, history and advice.

The browser-facing API is read-only.  This module never dispatches, never
accepts a command from a request, and never turns estimated numbers into
measured ones.
"""

from __future__ import annotations

import datetime as dt
import math
from pathlib import Path
from typing import Any

from .acceptance import load_supervision, utc_now
from .practical import _read_events, derive_durations, first_acceptance, load_settings
from .usage import refresh_usage, task_usage

LOW_SAMPLE = 5
MIN_COMPARE = 3


def _finite(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _int(value: Any) -> int | None:
    number = _finite(value)
    if number is None or number < 0:
        return None
    return int(round(number))


def _safe_text(value: Any, limit: int = 160) -> str:
    return " ".join(str(value or "").replace("\r", " ").replace("\n", " ").split())[:limit]


def _category(task: dict[str, Any]) -> str:
    return _safe_text(task.get("category"), 40) or "general"


def _checks(task: dict[str, Any]) -> dict[str, Any]:
    acceptance = task.get("acceptance") if isinstance(task.get("acceptance"), dict) else None
    if acceptance:
        status = str(acceptance.get("status") or "unverified")
        if not acceptance.get("ran") and status == "failed":
            status = "failed"
        elif not acceptance.get("ran") and status not in ("blocked", "not_run", "failed"):
            status = "not_run"
        passed = _int(acceptance.get("passed")) or 0
        failed = _int(acceptance.get("failed")) or 0
        skipped = _int(acceptance.get("skipped")) or 0
        evidence = acceptance.get("evidence") if isinstance(acceptance.get("evidence"), dict) else None
        if evidence is None:
            evidence = {
                key: acceptance.get(key)
                for key in (
                    "kind", "status", "source", "reason", "checked_at", "checks",
                    "artifacts", "attempt_key", "browser", "not_supervisor_review",
                )
                if key in acceptance
            }
        return {
            "status": status,
            "passed": passed,
            "failed": failed,
            "skipped": skipped,
            "total": passed + failed + skipped,
            "evidence": evidence,
        }

    auto = task.get("auto_accept") if isinstance(task.get("auto_accept"), dict) else None
    if auto:
        status = str(auto.get("status") or "unverified")
        evidence = auto.get("evidence") if isinstance(auto.get("evidence"), dict) else {}
        passed = 1 if status == "passed" or evidence.get("verdict") == "PASS" else 0
        failed = 1 if status in ("failed", "rework_requested") or evidence.get("verdict") == "FAIL" else 0
        return {
            "status": "passed" if passed else ("failed" if failed else "unverified"),
            "passed": passed,
            "failed": failed,
            "skipped": 0,
            "total": passed + failed,
            "evidence": {
                "kind": "legacy_auto_accept",
                "verdict": evidence.get("verdict"),
                "receipt_hash": evidence.get("receipt_hash"),
                "checks_count": evidence.get("checks_count"),
                "results_ok": evidence.get("results_ok"),
                "verified_at": evidence.get("verified_at"),
                "not_supervisor_review": True,
            },
        }

    review = task.get("receipt_verified")
    return {
        "status": "passed" if review is True else ("unverified" if review is None else "failed"),
        "passed": 1 if review is True else 0,
        "failed": 0 if review is True or review is None else 1,
        "skipped": 0,
        "total": 1 if review is not None else 0,
        "evidence": {"kind": "receipt_flag", "not_supervisor_review": True},
    }


def _is_main_review_row(row: dict[str, Any]) -> bool:
    """An explicit hub/main-control review row, never a program-only check."""
    if row.get("not_supervisor_review") is False:
        return True
    if str(row.get("kind") or "") in ("review", "supervisor_review", "hub_review"):
        return True
    return str(row.get("source") or "") in ("hub_review", "supervisor_review", "review")


def _first_explicit_result(task: dict[str, Any]) -> dict[str, Any] | None:
    """First *main-control* verification result.

    ``acceptance_history`` normally contains program/automatic checks.  Those
    are deliberately ignored here; they are reported by ``_auto_result`` and
    ``auto_history`` instead.  A standalone passing test can never become the
    hub's first verification.
    """
    history = task.get("acceptance_history") if isinstance(task.get("acceptance_history"), list) else []
    rows = [row for row in history if isinstance(row, dict)]
    rows.sort(key=lambda row: str(row.get("checked_at") or row.get("at") or ""))
    for row in rows:
        if not _is_main_review_row(row) or not row.get("ran"):
            continue
        status = str(row.get("status") or "")
        if status == "passed":
            return {"status": "passed", "at": row.get("checked_at") or row.get("at"),
                    "basis": "main_review", "source": "acceptance_history"}
        if status == "failed":
            return {"status": "returned", "at": row.get("checked_at") or row.get("at"),
                    "basis": "main_review", "source": "acceptance_history"}
    lifecycle = first_acceptance(task)
    result = lifecycle.get("result")
    if result == "passed":
        return {"status": "passed", "at": lifecycle.get("at"),
                "basis": "review_lifecycle", "source": "review_lifecycle"}
    if result == "returned":
        return {"status": "returned", "at": lifecycle.get("at"),
                "basis": "review_lifecycle", "source": "review_lifecycle"}
    return None


def _auto_result(task: dict[str, Any]) -> dict[str, Any] | None:
    """First automatic/program acceptance result, kept separate from review."""
    history = task.get("acceptance_history") if isinstance(task.get("acceptance_history"), list) else []
    rows = [row for row in history if isinstance(row, dict)]
    rows.sort(key=lambda row: str(row.get("checked_at") or row.get("at") or ""))
    for row in rows:
        if _is_main_review_row(row):
            continue
        if not row.get("ran"):
            continue
        status = str(row.get("status") or "")
        if status == "passed":
            return {"status": "passed", "at": row.get("checked_at") or row.get("at"),
                    "source": "auto_acceptance"}
        if status in ("failed", "blocked", "not_run"):
            return {"status": "failed", "at": row.get("checked_at") or row.get("at"),
                    "source": "auto_acceptance"}
    acceptance = task.get("acceptance") if isinstance(task.get("acceptance"), dict) else None
    if acceptance and acceptance.get("ran"):
        status = str(acceptance.get("status") or "")
        if status == "passed":
            return {"status": "passed", "at": acceptance.get("checked_at"), "source": "auto_acceptance"}
        if status == "failed":
            return {"status": "failed", "at": acceptance.get("checked_at"), "source": "auto_acceptance"}
    auto = task.get("auto_accept") if isinstance(task.get("auto_accept"), dict) else None
    if auto:
        status = str(auto.get("status") or "")
        if status == "passed":
            return {"status": "passed", "at": auto.get("verified_at"), "source": "legacy_auto_accept"}
        if status in ("failed", "rework_requested"):
            return {"status": "failed", "at": auto.get("verified_at"), "source": "legacy_auto_accept"}
    return None


def _history(tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    groups: dict[str, dict[str, Any]] = {}
    for task in tasks:
        category = _category(task)
        row = groups.setdefault(category, {"category": category, "samples": 0, "passed": 0, "returned": 0, "excluded": 0})
        first = _first_explicit_result(task)
        if first is None:
            row["excluded"] += 1
            continue
        row["samples"] += 1
        row["passed" if first["status"] == "passed" else "returned"] += 1
    rows = []
    for row in groups.values():
        samples = int(row["samples"])
        rows.append({
            **row,
            "pass_rate": round(row["passed"] / samples, 4) if samples else None,
            "low_sample": samples < LOW_SAMPLE,
        })
    rows.sort(key=lambda item: (-item["samples"], item["category"]))
    return rows


def _auto_history(tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    groups: dict[str, dict[str, Any]] = {}
    for task in tasks:
        category = _category(task)
        row = groups.setdefault(category, {"category": category, "samples": 0, "passed": 0, "failed": 0, "excluded": 0})
        first = _auto_result(task)
        if first is None:
            row["excluded"] += 1
            continue
        row["samples"] += 1
        row["passed" if first["status"] == "passed" else "failed"] += 1
    rows = []
    for row in groups.values():
        samples = int(row["samples"])
        rows.append({
            **row,
            "pass_rate": round(row["passed"] / samples, 4) if samples else None,
            "low_sample": samples < LOW_SAMPLE,
        })
    rows.sort(key=lambda item: (-item["samples"], item["category"]))
    return rows


def _mode(task: dict[str, Any]) -> str:
    executor = str(task.get("executor") or "").strip().lower()
    decision = task.get("dispatch_decision") if isinstance(task.get("dispatch_decision"), dict) else {}
    chosen = str(decision.get("chosen") or "").strip().lower()
    # The actual executor wins over the dispatch decision.  In particular,
    # "Codex directly dispatched DSH" is a DSH task, not a Codex direct edit.
    if executor == "dsh":
        return "dsh"
    if executor == "codex":
        return "direct"
    if chosen in ("codex", "codex-direct-edit", "direct"):
        return "direct"
    if chosen in ("dsh", "antigravity", "neon"):
        return "dsh"
    if task.get("initiator") in ("codex", "antigravity"):
        return "dsh"
    return "unknown"


def _avg(values: list[float]) -> float | None:
    return round(sum(values) / len(values), 4) if values else None


def _mode_metrics(tasks: list[dict[str, Any]], by_task: dict[str, dict[str, Any]]) -> dict[str, Any]:
    modes: dict[str, list[dict[str, Any]]] = {"direct": [], "dsh": []}
    for task in tasks:
        mode = _mode(task)
        if mode in modes:
            modes[mode].append(task)
    out: dict[str, Any] = {}
    for mode, rows in modes.items():
        durations: list[float] = []
        codex_new: list[float] = []
        dsh_tokens: list[float] = []
        input_tokens: list[float] = []
        output_tokens: list[float] = []
        fees: list[float] = []
        codex_fees: list[float] = []
        dsh_fees: list[float] = []
        rework_tasks = 0
        auto_ok = 0
        passed = 0
        returned = 0
        first_samples = 0
        quota: list[float] = []
        for task in rows:
            tid = str(task.get("task_id") or "")
            report = by_task.get(tid) or {}
            usage = report.get("usage") or {}
            duration = (report.get("durations") or {}).get("total_ms")
            if _finite(duration) is not None:
                durations.append(float(duration))
            codex = usage.get("codex") or {}
            dsh = usage.get("dsh") or {}
            task_input = 0.0
            task_output = 0.0
            task_fee = 0.0
            task_any = False
            fee_any = False
            fee_complete = True
            if codex.get("available"):
                codex_new.append(float((codex.get("input") or 0) + (codex.get("output") or 0)))
                task_input += float(codex.get("input") or 0)
                task_output += float(codex.get("output") or 0)
                task_any = True
                if (codex.get("fee") or {}).get("available"):
                    amount = float(codex["fee"]["amount"])
                    task_fee += amount
                    fee_any = True
                    codex_fees.append(amount)
                else:
                    fee_complete = False
            if dsh.get("available"):
                dsh_tokens.append(float((dsh.get("input") or 0) + (dsh.get("output") or 0)))
                task_input += float(dsh.get("input") or 0)
                task_output += float(dsh.get("output") or 0)
                task_any = True
                if (dsh.get("fee") or {}).get("available"):
                    amount = float(dsh["fee"]["amount"])
                    task_fee += amount
                    fee_any = True
                    dsh_fees.append(amount)
                else:
                    fee_complete = False
            if task_any:
                # Add the two providers first, then average per task.  This
                # avoids double-weighting tasks that used both Codex and DSH.
                input_tokens.append(task_input)
                output_tokens.append(task_output)
            if fee_any and fee_complete:
                fees.append(round(task_fee, 8))
            first = _first_explicit_result(task)
            if first is not None:
                first_samples += 1
                if first["status"] == "passed":
                    passed += 1
                else:
                    returned += 1
            if int(task.get("rework_count") or 0) > 0 or (first is not None and first["status"] == "returned"):
                rework_tasks += 1
            if (usage.get("quota") or {}).get("delta_pct"):
                quota.extend(float(v) for v in usage["quota"]["delta_pct"].values() if _finite(v) is not None)
            checks = report.get("checks") or {}
            if (checks.get("total") or 0) > 0:
                auto_ok += 1
        samples = len(rows)
        rework_rate = round(min(1.0, rework_tasks / samples), 4) if samples else None
        out[mode] = {
            "samples": samples,
            "first_samples": first_samples,
            "passed": passed,
            "returned": returned,
            "pass_rate": round(passed / first_samples, 4) if first_samples else None,
            "avg_duration_ms": _avg(durations),
            "avg_codex_new_tokens": _avg(codex_new),
            "avg_dsh_tokens": _avg(dsh_tokens),
            "avg_input_tokens": _avg(input_tokens),
            "avg_output_tokens": _avg(output_tokens),
            "avg_fee": _avg(fees),
            "avg_codex_fee": _avg(codex_fees),
            "avg_dsh_fee": _avg(dsh_fees),
            "fee_samples": len(fees),
            "rework_tasks": rework_tasks,
            "rework_rate": rework_rate,
            "auto_verifiable_rate": round(auto_ok / samples, 4) if samples else None,
            "avg_quota_pressure_pct": _avg(quota),
        }
    return out


def _prior_category(category: str, title: str, notes: str) -> str:
    text = f"{category} {title} {notes}".lower()
    visual = any(word in text for word in (
        "frontend", "ui", "visual", "design", "css", "layout", "orbit", "侧栏", "视觉", "样式", "界面",
    ))
    testable = any(word in text for word in (
        "backend", "api", "data", "batch", "test", "migration", "cli", "接口", "批量", "数据", "测试", "迁移",
    ))
    if visual:
        return "direct"
    if testable:
        return "dsh"
    return "direct"


def _recommendation(
    tasks: list[dict[str, Any]],
    history: list[dict[str, Any]],
    by_task: dict[str, dict[str, Any]],
    *,
    category: str,
    title: str = "",
    notes: str = "",
    files: int = 0,
    track: str = "",
    risk: str = "",
    quotas: dict[str, Any] | None = None,
    settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    metrics = _mode_metrics(tasks, by_task)
    category_history = next((row for row in history if row["category"] == category), None)
    total_samples = int(category_history["samples"]) if category_history else 0
    prior = _prior_category(category, title, notes)
    if files >= 8 and prior == "direct":
        prior = "dsh"
    direct = metrics.get("direct") or {}
    dsh = metrics.get("dsh") or {}
    direct_samples = int(direct.get("first_samples") or 0)
    dsh_samples = int(dsh.get("first_samples") or 0)
    compare_ready = direct_samples >= MIN_COMPARE and dsh_samples >= MIN_COMPARE
    low_sample = total_samples < LOW_SAMPLE or not compare_ready

    def both(key: str) -> bool:
        return _finite(direct.get(key)) is not None and _finite(dsh.get(key)) is not None

    comparable_keys = (
        "pass_rate", "avg_duration_ms", "avg_fee",
        "avg_codex_new_tokens", "avg_dsh_tokens", "avg_input_tokens",
    )
    comparison_available = compare_ready and any(both(key) for key in comparable_keys)
    fee_ready = both("avg_fee")
    time_ready = both("avg_duration_ms")

    scores: dict[str, float] = {}
    reasons: list[str] = []
    for mode in ("direct", "dsh"):
        row = metrics.get(mode) or {}
        if not row.get("samples"):
            continue
        score = 0.0
        if row.get("pass_rate") is not None:
            score += float(row["pass_rate"]) * 0.55
        if row.get("auto_verifiable_rate") is not None:
            score += float(row["auto_verifiable_rate"]) * 0.15
        if row.get("rework_rate") is not None:
            score -= float(row["rework_rate"]) * 0.20
        scores[mode] = round(score, 4)
    executor = "codex" if prior == "direct" else "dsh"
    confidence = "insufficient"
    if total_samples:
        confidence = "high" if compare_ready and total_samples >= 10 else ("medium" if total_samples >= MIN_COMPARE * 2 else "low")
    if compare_ready and scores:
        best = max(scores, key=scores.get)
        # Visual work stays direct unless DSH is clearly better on evidence.
        if prior == "direct" and best == "dsh":
            if scores.get("dsh", 0) - scores.get("direct", 0) > 0.08:
                executor = "dsh"
            else:
                executor = "codex"
        else:
            executor = "codex" if best == "direct" else "dsh"
        reasons.append("同类样本显示 " + ("直接开发" if best == "direct" else "DSH 执行") + " 的首验与返工综合更稳")
    else:
        reasons.append("同类可比较样本不足，按任务形态给先验建议")

    if comparison_available:
        parts: list[str] = []
        for label, row in (("直接", direct), ("DSH", dsh)):
            bits: list[str] = []
            if row.get("pass_rate") is not None:
                bits.append(f"主控首验通过 {float(row['pass_rate']) * 100:.0f}%（n={int(row.get('first_samples') or 0)}）")
            if row.get("avg_codex_new_tokens") is not None:
                bits.append(f"主控新增 {int(round(float(row['avg_codex_new_tokens'])))} tokens/任务")
            if row.get("avg_dsh_tokens") is not None:
                bits.append(f"执行 {int(round(float(row['avg_dsh_tokens'])))} tokens/任务")
            if row.get("avg_fee") is not None:
                bits.append(f"费用 {float(row['avg_fee']):.4f}")
            if row.get("avg_duration_ms") is not None:
                bits.append(f"耗时 {float(row['avg_duration_ms']) / 60000:.1f} 分钟")
            if row.get("rework_rate") is not None:
                bits.append(f"退回任务 {float(row['rework_rate']) * 100:.0f}%")
            if bits:
                parts.append(f"{label}：" + "，".join(bits))
        if parts:
            reasons.append("实测对比 " + "；".join(parts))
        if not fee_ready:
            reasons.append("费率未配置或费用样本不完整，未比较费用")
        if not time_ready:
            reasons.append("实测时长样本不足，未比较时间")

    if prior == "direct":
        reasons.append("视觉/界面类判断偏向直接开发")
    else:
        reasons.append("可测、批量或跨文件工作偏向 DSH")
    if direct_samples or dsh_samples:
        reasons.append(f"主控首验样本：直接 {direct_samples}，DSH {dsh_samples}")
    if low_sample:
        reasons.append(
            f"低样本：同类主控首验 {total_samples} 个，直接/DSH 各需至少 {MIN_COMPARE} 个"
            f"（当前 {direct_samples}/{dsh_samples}），置信度偏低"
        )
    if files >= 4:
        reasons.append(f"涉及 {files} 个文件")
    if risk.lower() == "high":
        reasons.append("高风险任务，建议保留验收回执；风险本身不强制改派 DSH")

    quota_warnings: list[str] = []
    low_quota = float((settings or {}).get("automation", {}).get("low_quota_pct", 15))
    for role in ("hub", "advisor"):
        entry = (quotas or {}).get(role) if isinstance((quotas or {}).get(role), dict) else {}
        pct = _finite(entry.get("remaining_pct"))
        if pct is not None and pct < low_quota:
            quota_warnings.append(f"{role} 额度仅 {pct:.1f}%")
    if quota_warnings:
        reasons.append("；".join(quota_warnings))

    return {
        "executor": executor,
        "mode": "direct" if executor == "codex" else "dsh",
        "category": category,
        "reason": "；".join(reasons) + "。不自动派单，需人工确认。",
        "confidence": confidence,
        "low_sample": low_sample,
        "samples": total_samples,
        "title": title,
        "comparison": {
            "available": bool(comparison_available),
            "reason": None if comparison_available else "insufficient_reliable_samples",
            "modes": metrics,
            "scores": scores,
            "basis": "main_control_first_review",
            "fee_ready": bool(fee_ready),
            "time_ready": bool(time_ready),
            "details": {
                "direct": {key: direct.get(key) for key in (
                    "samples", "first_samples", "pass_rate", "rework_rate",
                    "avg_codex_new_tokens", "avg_dsh_tokens", "avg_fee",
                    "avg_duration_ms", "auto_verifiable_rate",
                )},
                "dsh": {key: dsh.get(key) for key in (
                    "samples", "first_samples", "pass_rate", "rework_rate",
                    "avg_codex_new_tokens", "avg_dsh_tokens", "avg_fee",
                    "avg_duration_ms", "auto_verifiable_rate",
                )},
            },
        },
        "budget": {
            "hub_remaining_pct": ((quotas or {}).get("hub") or {}).get("remaining_pct") if isinstance((quotas or {}).get("hub"), dict) else None,
            "advisor_remaining_pct": ((quotas or {}).get("advisor") or {}).get("remaining_pct") if isinstance((quotas or {}).get("advisor"), dict) else None,
            "warnings": quota_warnings,
        },
        "manual_confirmation_required": True,
        "auto_dispatch": False,
        "starts_external_client": False,
    }


def build_supervision(
    store: Any,
    *,
    category: str | None = None,
    task_id: str | None = None,
    query: dict[str, Any] | None = None,
    refresh: bool = False,
) -> dict[str, Any]:
    data_dir = Path(store.data_dir)
    if refresh:
        try:
            refresh_usage(store, task_ids=[task_id] if task_id else None, backfill=False)
        except Exception:
            pass
    all_tasks = [task for task in store.get_tasks() if isinstance(task, dict)]
    selected = all_tasks
    if task_id:
        selected = [task for task in selected if str(task.get("task_id") or "") == task_id]
    elif category:
        selected = [task for task in selected if _category(task) == category]
    events = _read_events(data_dir)
    pricing = load_supervision(data_dir)["pricing"]
    usage_by_task: dict[str, dict[str, Any]] = {}
    metrics_by_task: dict[str, dict[str, Any]] = {}
    for task in all_tasks:
        tid = str(task.get("task_id") or "")
        usage = task_usage(task, events, store.get_config(), pricing)
        usage_by_task[tid] = usage
        metrics_by_task[tid] = {
            "usage": usage,
            "checks": _checks(task),
            "durations": derive_durations(task),
        }
    by_task: dict[str, dict[str, Any]] = {}
    for task in selected:
        tid = str(task.get("task_id") or "")
        usage = usage_by_task.get(tid) or task_usage(task, events, store.get_config(), pricing)
        checks = _checks(task)
        warnings: list[str] = []
        if checks["status"] in ("not_run", "unverified"):
            warnings.append("verification_not_run")
        if checks["status"] == "failed":
            warnings.append("acceptance_failed")
        if not (usage.get("codex", {}).get("available") or usage.get("dsh", {}).get("available")):
            warnings.append("usage_missing")
        repair = task.get("repair") if isinstance(task.get("repair"), dict) else {}
        if repair.get("blocked"):
            warnings.append("repair_blocked")
        by_task[tid] = {
            "task_id": tid,
            "title": task.get("title", ""),
            "category": _category(task),
            "status": task.get("status"),
            "executor": task.get("executor") or ("codex" if _mode(task) == "direct" else None),
            "initiator": task.get("initiator"),
            "mode": _mode(task),
            "checks": checks,
            "usage": usage,
            "repairs": int(task.get("repair_count") or repair.get("attempts") or 0),
            "warnings": warnings,
            "durations": derive_durations(task),
            "first_result": _first_explicit_result(task),
            "auto_result": _auto_result(task),
        }
    history_source = all_tasks if (task_id or not category) else selected
    history = _history(history_source)
    auto_history = _auto_history(history_source)
    query = query or {}
    focus = selected[0] if task_id and selected else (selected[0] if len(selected) == 1 else None)
    focus_category = category or (query.get("category") if isinstance(query.get("category"), str) else None)
    if not focus_category and focus is not None:
        focus_category = _category(focus)
    focus_category = focus_category or (history[0]["category"] if history else "general")
    title = str(query.get("title") or (focus.get("title") if focus else "") or "")
    notes = str(query.get("notes") or (focus.get("notes") if focus else "") or "")
    files = _int(query.get("files")) or 0
    recommendation = _recommendation(
        [task for task in all_tasks if _category(task) == focus_category],
        history,
        metrics_by_task,
        category=focus_category,
        title=title,
        notes=notes,
        files=files,
        track=str(query.get("track") or (focus.get("track") if focus else "") or ""),
        risk=str(query.get("risk") or ""),
        quotas=store.get_quotas(),
        settings=load_settings(data_dir),
    )
    return {
        "ok": True,
        "generated_at": utc_now(),
        "category": category or (focus_category if task_id else None),
        "filters": {"category": category or "", "task": task_id or ""},
        "tasks": by_task,
        "history": history,
        "history_basis": "main_control_first_review",
        "auto_history": auto_history,
        "auto_history_basis": "program_acceptance",
        "recommendation": recommendation,
    }
