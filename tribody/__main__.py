"""Command-line interface for TriBody Agents."""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from .collectors import collect_local_sessions_metadata
from .config import _configure_console_utf8, ensure_initialized, load_config, resolve_data_dir
from .executor import dispatch_to_executor
from .public_progress import bind_turn
from .routing import evaluate_routing, reserve_advisor_gate
from .server import TriBodyApp, run_server
from .store import TriBodyStore
from .verify import create_receipt, verify_receipt
from .practical import build_cost_report, record_cost_event
from .acceptance import run_acceptance
from .supervision import build_supervision
from .usage import refresh_usage


def main(argv: list[str] | None = None) -> int:
    _configure_console_utf8()
    parser = argparse.ArgumentParser(
        prog="tribody",
        description="TriBody Agents: Three-body multi-agent orchestration cockpit & 3D orbital telemetry CLI.",
    )
    parser.add_argument("--data-dir", default=None, help="Workspace data directory (default: $TRIBODY_HOME or ./data)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init", help="Initialize an empty TriBody workspace")
    p_init.set_defaults(cmd="init")

    p_serve = sub.add_parser("serve", help="Start the local Cockpit & 3D Orbital Web App server")
    p_serve.add_argument("--host", default=None)
    p_serve.add_argument("--port", type=int, default=None)
    p_serve.add_argument("--demo", action="store_true", help="Start in synthetic Demo mode")
    p_serve.add_argument("--lan", action="store_true", help="Bind 0.0.0.0 for iPad / LAN supervision")
    p_serve.add_argument("--read-only-lan", action="store_true", help="Make non-localhost LAN viewers read-only")
    p_serve.add_argument("--open", action="store_true", dest="open_browser",
                         help="Open the dashboard in the default browser once the server is listening")

    p_status = sub.add_parser("status", help="Evaluate dynamic routing recommendation and gate budget")
    p_status.add_argument("--lang", choices=("en", "zh"), default="zh")
    p_status.add_argument("--priority", choices=("normal", "critical"), default="normal", help="Set critical for important projects that must consult Advisor")
    p_status.add_argument("--project", default=None, help="Project name to match against routing.must_consult_projects")
    p_status.add_argument("--hook", action="store_true", help="Output SessionStart hook JSON")
    p_status.add_argument("--json", action="store_true", help="Output structured JSON")

    p_quota = sub.add_parser("quota", help="Update observed quota telemetry for a role")
    p_quota.add_argument("role", nargs="?", choices=("hub", "executor", "advisor"))
    p_quota.add_argument("--remaining", type=float, default=None, help="Remaining quota percentage (0-100)")
    p_quota.add_argument("--burn", type=float, default=None, help="Estimated burn rate (pct/hour)")
    p_quota.add_argument("--window", default="5h window")
    p_quota.add_argument("--resets-at", default=None, help="ISO-8601 reset timestamp (optional)")
    p_quota.add_argument("--source", default="cli")
    p_quota.add_argument("--sync", action="store_true",
                         help="Refresh every role (real provider if configured, otherwise burn-rate estimate)")

    p_task = sub.add_parser("task", help="Create or update tasks")
    task_sub = p_task.add_subparsers(dest="task_cmd", required=True)
    pt_new = task_sub.add_parser("create")
    pt_new.add_argument("title")
    pt_new.add_argument("--owner", choices=("hub", "executor", "advisor"), default="hub")
    pt_new.add_argument("--project", default="default")
    pt_new.add_argument("--track", default="track2")
    pt_new.add_argument("--stage", choices=("intake", "plan", "execute", "review", "done"), default="execute")
    pt_new.add_argument("--progress", type=int, default=None)
    pt_new.add_argument("--notes", default="")
    pt_new.add_argument("--category", default=None)
    pt_upd = task_sub.add_parser("update")
    pt_upd.add_argument("task_id")
    pt_upd.add_argument("--status", choices=("in_progress", "review", "done", "blocked"), default=None)
    pt_upd.add_argument("--stage", choices=("intake", "plan", "execute", "review", "done"), default=None)
    pt_upd.add_argument("--progress", type=int, default=None)
    pt_upd.add_argument("--owner", choices=("hub", "executor", "advisor"), default=None)
    pt_upd.add_argument("--notes", default=None)
    pt_upd.add_argument("--report", default=None, help="Public stage conclusion shown in the progress timeline")
    pt_upd.add_argument("--category", default=None)
    pt_rev = task_sub.add_parser("review")
    pt_rev.add_argument("task_id")
    pt_rev.add_argument("--evidence", required=True, help="Public evidence/结论 recorded for supervisor review")
    pt_rev.add_argument("--reviewer", action="append", default=[], help="Reviewer label (repeatable)")

    p_disp = sub.add_parser("dispatch", help="Log a directed handoff or dispatch a real Executor command")
    p_disp.add_argument("--from", dest="source", choices=("hub", "executor", "advisor"), default="hub")
    p_disp.add_argument("--to", dest="target", choices=("hub", "executor", "advisor"), default="executor")
    p_disp.add_argument("--kind", choices=("dispatch", "receipt", "consult"), default="dispatch")
    p_disp.add_argument("--status", default="active")
    p_disp.add_argument("--task-id", default=None)
    p_disp.add_argument("--exec", dest="exec_name", default=None, help="Executor template name (e.g. codex). Dry-run unless --run is set.")
    p_disp.add_argument("--run", action="store_true", help="Actually spawn the configured executor (otherwise prints dry-run command)")
    p_disp.add_argument("--wait", action="store_true", help="Wait for executor completion and collect logs/receipt")
    p_disp.add_argument("--timeout", type=int, default=None, help="Execution timeout in seconds")
    p_disp.add_argument("--workspace", default=".", help="Working directory for --exec")
    p_disp.add_argument("--prompt-file", default=None, help="Read task brief from file instead of positional summary")
    p_disp.add_argument("--verify-cmd", action="append", default=[], help="Allowlisted verification command to run after --exec --run --wait")
    p_disp.add_argument("--task-type", "--category", dest="task_type", default=None, help="Task category used to pick the default local acceptance profile")
    p_disp.add_argument("--verify-mode", choices=("auto", "none"), default="auto", help="auto: task-type default checks; none: mark unverified")
    p_disp.add_argument("--repair-origin", choices=("unknown", "user", "hub", "auto"), default="unknown",
                        help="Classify a failed acceptance hand-back; auto is set by the repair loop")
    p_disp.add_argument(
        "--initiator",
        choices=("codex", "antigravity", "neon"),
        default=None,
        help="Record task-level origin: codex or antigravity (neon alias). Both target DSH.",
    )
    p_disp.add_argument("summary", nargs="?", default="")

    p_col = sub.add_parser("collect", help="Opt-in metadata-only local session collector (no transcript reads)")
    p_col.add_argument("--once", action="store_true", help="Run one metadata scan and exit")
    p_col.add_argument("--watch", action="store_true", help="Continuously poll session metadata")
    p_col.add_argument("--interval", type=float, default=10.0, help="Polling interval in seconds for --watch")
    p_col.add_argument("--enable", action="store_true", help="Explicitly opt in for this invocation even if disabled in config.json")
    p_col.add_argument("--sessions-dir", default=None, help="Override sessions directory (default: $CODEX_HOME/sessions or ~/.codex/sessions)")

    p_sess = sub.add_parser("session", help="Register or update an active session satellite")
    p_sess.add_argument("session_id")
    p_sess.add_argument("--role", choices=("hub", "executor", "advisor"), required=True)
    p_sess.add_argument("--label", required=True)
    p_sess.add_argument("--status", choices=("running", "idle", "done"), default="running")
    p_sess.add_argument("--task-id", default=None)

    p_gate = sub.add_parser("gate", help="Reserve a scarce Advisor gate slot")
    p_gate.add_argument("--event-id", required=True)
    p_gate.add_argument("--gate", required=True)
    p_gate.add_argument("--reason", default="")
    p_gate.add_argument("--override", action="store_true", help="Critical-project override (bypasses auto-saver cap, still recorded in 5h ledger)")

    p_ver = sub.add_parser("verify", help="Create or verify deterministic SHA-256 receipts")
    ver_sub = p_ver.add_subparsers(dest="ver_cmd", required=True)
    pv_mk = ver_sub.add_parser("create")
    pv_mk.add_argument("--workspace", required=True)
    pv_mk.add_argument("--task-id", required=True)
    pv_mk.add_argument("--out", required=True)
    pv_mk.add_argument("--command", action="append", default=[])
    pv_mk.add_argument("--summary", default="")
    pv_ck = ver_sub.add_parser("check")
    pv_ck.add_argument("receipt_path")

    p_cost = sub.add_parser("cost", help="Record or report real per-task usage")
    cost_sub = p_cost.add_subparsers(dest="cost_cmd", required=True)
    pc_rec = cost_sub.add_parser("record", help="Supplement measured totals from a CLI/API run")
    pc_rec.add_argument("--task-id", required=True)
    pc_rec.add_argument("--role", choices=("executor", "hub", "advisor"), default="executor")
    pc_rec.add_argument("--phase", choices=("develop", "verify", "rework", "other"), default="develop")
    pc_rec.add_argument("--input", type=int, default=None, help="Input tokens (including cache reads)")
    pc_rec.add_argument("--cache-read", type=int, default=None)
    pc_rec.add_argument("--cache-write", type=int, default=None)
    pc_rec.add_argument("--output", type=int, default=None)
    pc_rec.add_argument("--total", type=int, default=None)
    pc_rec.add_argument("--quota-pct", type=float, default=None, help="Explicit quota consumption for this task")
    pc_rec.add_argument("--session-id", default="")
    pc_rec.add_argument("--run-id", default="")
    pc_rec.add_argument("--source", default="cli")
    pc_rec.add_argument("--note", default="")
    pc_rep = cost_sub.add_parser("report")
    pc_rep.add_argument("--task-id", default=None)
    pc_rep.add_argument("--project", default=None)

    p_supervision = sub.add_parser("supervision", help="Read-only checks, exact usage, history and dispatch advice")
    p_supervision.add_argument("--category", default=None)
    p_supervision.add_argument("--task", default=None)
    p_supervision.add_argument("--title", default="")
    p_supervision.add_argument("--notes", default="")
    p_supervision.add_argument("--files", type=int, default=0)
    p_supervision.add_argument("--track", default="")
    p_supervision.add_argument("--risk", choices=("low", "medium", "high"), default="")

    p_usage = sub.add_parser("usage", help="Bind and report exact DSH/Codex task usage")
    usage_sub = p_usage.add_subparsers(dest="usage_cmd", required=True)
    pu_ref = usage_sub.add_parser("refresh")
    pu_ref.add_argument("--task-id", default=None)
    pu_ref.add_argument("--backfill", action="store_true", help="Reconstruct only unique historical run windows")
    pu_rep = usage_sub.add_parser("report")
    pu_rep.add_argument("--task-id", default=None)

    p_accept = sub.add_parser("acceptance", help="Run the local task-type acceptance profile")
    accept_sub = p_accept.add_subparsers(dest="accept_cmd", required=True)
    pa_run = accept_sub.add_parser("run")
    pa_run.add_argument("--task-id", required=True)
    pa_run.add_argument("--task-type", "--category", dest="task_type", default=None)
    pa_run.add_argument("--cmd", dest="accept_commands", action="append", default=[], help="Explicit allowlisted command (repeatable)")
    pa_run.add_argument("--mode", choices=("auto", "explicit", "none"), default="auto")
    pa_run.add_argument("--run-id", default="")

    args = parser.parse_args(argv)
    data_dir = resolve_data_dir(args.data_dir)

    if args.cmd == "init":
        cfg_path = ensure_initialized(data_dir)
        (data_dir / "inbox").mkdir(parents=True, exist_ok=True)
        print(json.dumps({"ok": True, "data_dir": str(data_dir), "config": str(cfg_path)}, ensure_ascii=False))
        return 0

    store = TriBodyStore(data_dir)

    if args.cmd == "serve":
        cfg = load_config(data_dir)
        host = "0.0.0.0" if args.lan else (args.host or cfg["server"]["host"])
        port = args.port or int(cfg["server"]["port"])
        run_server(
            host=host,
            port=port,
            data_dir=data_dir,
            demo_mode=args.demo,
            read_only_lan=args.read_only_lan,
            open_browser=args.open_browser,
        )
        return 0

    if args.cmd == "status":
        routing = evaluate_routing(
            store.get_quotas(),
            store.get_gates(limit=100),
            store.get_config(),
            priority=args.priority,
            project=args.project,
        )
        if args.json:
            print(json.dumps(routing, indent=2, ensure_ascii=False))
        elif args.hook:
            msg = routing["summary_zh"] if args.lang == "zh" else routing["summary_en"]
            print(json.dumps({"injectSteps": [{"systemMessage": {"systemMessage": msg}}]}, ensure_ascii=False))
        else:
            print(routing["summary_zh"] if args.lang == "zh" else routing["summary_en"])
        return 0

    if args.cmd == "quota":
        if getattr(args, "sync", False):
            from .quota_sync import sync_once

            print(json.dumps(sync_once(store, store.get_config()), indent=2, ensure_ascii=False))
            return 0
        if not args.role or args.remaining is None:
            print(json.dumps({"ok": False, "error": "role and --remaining are required unless --sync is used"}))
            return 2
        out = store.set_quota(
            role=args.role,
            remaining_pct=args.remaining,
            burn_rate_pct_per_h=args.burn,
            window_label=args.window,
            resets_at=args.resets_at,
            source=args.source,
        )
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return 0

    if args.cmd == "task":
        if args.task_cmd == "create":
            out = store.create_task(
                title=args.title,
                owner=args.owner,
                project=args.project,
                track=args.track,
                stage=args.stage,
                progress=args.progress,
                notes=args.notes,
                category=args.category,
            )
            bind_turn(store.data_dir, out["task_id"])
        elif args.task_cmd == "update":
            out = store.update_task(
                args.task_id,
                status=args.status,
                stage=args.stage,
                progress=args.progress,
                owner=args.owner,
                notes=args.notes,
                category=args.category,
                report=args.report,
            )
        else:
            out = store.record_supervisor_review(
                args.task_id,
                evidence=args.evidence,
                reviewers=args.reviewer or None,
            )
        print(json.dumps(TriBodyApp.public_task(out), indent=2, ensure_ascii=False))
        return 0

    if args.cmd == "dispatch":
        if args.initiator:
            if args.source != "hub" or args.target != "executor":
                parser.error("--initiator requires --from hub --to executor")
            if args.exec_name and args.exec_name != "dsh":
                parser.error("--initiator requires --exec dsh")
        prompt_text = Path(args.prompt_file).read_text(encoding="utf-8") if args.prompt_file else args.summary
        if args.exec_name:
            out = dispatch_to_executor(
                store=store,
                executor_name=args.exec_name,
                prompt=prompt_text,
                workspace=Path(args.workspace),
                execute=args.run,
                wait=bool(args.wait or args.verify_cmd),
                timeout=args.timeout,
                task_id=args.task_id,
                verify_commands=args.verify_cmd or None,
                initiator=args.initiator,
                task_type=args.task_type,
                verify_mode=args.verify_mode,
                repair_origin=args.repair_origin,
            )
            print(json.dumps(out, indent=2, ensure_ascii=False))
            return 0 if out.get("ok") else 1
        out = store.record_dispatch(
            source=args.source,
            target=args.target,
            summary=prompt_text,
            kind=args.kind,
            status=args.status,
            task_id=args.task_id,
            initiator=args.initiator,
        )
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return 0

    if args.cmd == "cost":
        if args.cost_cmd == "record":
            task = next((t for t in store.get_tasks() if t.get("task_id") == args.task_id), None)
            if task is None:
                parser.error(f"task not found: {args.task_id}")
            event = record_cost_event(
                data_dir,
                task_id=args.task_id,
                project=str(task.get("project") or "default"),
                role=args.role,
                phase=args.phase,
                kind="usage",
                values={
                    "input_tokens": args.input,
                    "cache_read_tokens": args.cache_read,
                    "cache_write_tokens": args.cache_write,
                    "output_tokens": args.output,
                    "total_tokens": args.total,
                    "quota_pct": args.quota_pct,
                },
                source=args.source,
                quality="measured",
                session_id=args.session_id,
                run_id=args.run_id,
                note=args.note,
            )
            print(json.dumps(event, indent=2, ensure_ascii=False))
            return 0
        report = build_cost_report(
            store.get_tasks(),
            data_dir,
            store.get_config(),
            task_id=args.task_id,
            project=args.project,
        )
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0

    if args.cmd == "supervision":
        out = build_supervision(
            store,
            category=args.category,
            task_id=args.task,
            query={
                "title": args.title,
                "notes": args.notes,
                "files": args.files,
                "track": args.track,
                "risk": args.risk,
            },
        )
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return 0

    if args.cmd == "usage":
        if args.usage_cmd == "refresh":
            out = refresh_usage(
                store,
                task_ids=[args.task_id] if args.task_id else None,
                backfill=bool(args.backfill),
            )
            print(json.dumps(out, indent=2, ensure_ascii=False))
            return 0
        out = build_supervision(store, task_id=args.task_id, refresh=False)
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return 0

    if args.cmd == "acceptance":
        if args.mode == "explicit" and not args.accept_commands:
            parser.error("--mode explicit requires --cmd")
        out = run_acceptance(
            store,
            task_id=args.task_id,
            task_type=args.task_type,
            explicit_commands=args.accept_commands or None,
            mode=args.mode,
            run_id=args.run_id,
        )
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return 0 if out.get("status") == "passed" else 1

    if args.cmd == "collect":
        sdir = Path(args.sessions_dir) if args.sessions_dir else None
        enabled_ov = True if args.enable else None
        if args.watch:
            try:
                while True:
                    res = collect_local_sessions_metadata(store, enabled_override=enabled_ov, sessions_dir=sdir)
                    print(json.dumps(res, ensure_ascii=False), flush=True)
                    time.sleep(max(2.0, args.interval))
            except KeyboardInterrupt:
                return 0
        res = collect_local_sessions_metadata(store, enabled_override=enabled_ov, sessions_dir=sdir)
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return 0

    if args.cmd == "session":
        out = store.upsert_session(
            session_id=args.session_id,
            role=args.role,
            label=args.label,
            status=args.status,
            task_id=args.task_id,
        )
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return 0

    if args.cmd == "gate":
        out = reserve_advisor_gate(
            store,
            event_id=args.event_id,
            gate=args.gate,
            reason=args.reason,
            override=args.override,
        )
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return 0 if out.get("allowed") else 2

    if args.cmd == "verify":
        if args.ver_cmd == "create":
            out = create_receipt(
                workspace=Path(args.workspace),
                task_id=args.task_id,
                commands=args.command,
                summary=args.summary,
                output_path=Path(args.out),
            )
            print(json.dumps(out, indent=2, ensure_ascii=False))
            return 0
        out = verify_receipt(Path(args.receipt_path))
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return 0 if out.get("verdict") == "PASS" else 1

    return 1


if __name__ == "__main__":
    sys.exit(main())
