"""Print one bounded verification brief from the local cockpit. No actions or model calls."""
from __future__ import annotations

import argparse
import json
import re
import sys
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler


class LocalOnly(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _short(value, limit=100):
    if not isinstance(value, str):
        return "—"
    text = " ".join(value.split())
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _number(value):
    return f"{value:,}" if type(value) is int and value >= 0 else "—"


def render(task_id, snapshot):
    task = snapshot.get("tasks", {}).get(task_id)
    if not task:
        raise ValueError("任务没有本机验收记录")
    check = task.get("checks") or {}
    evidence = check.get("evidence") or {}
    if not isinstance(evidence, dict):
        evidence = {}
    lines = [
        f"{task_id} · 程序验收 {_short(check.get('status'))} · 不代表监工评审",
        f"通过 {_number(check.get('passed'))} ｜ 失败 {_number(check.get('failed'))} ｜ "
        f"跳过 {_number(check.get('skipped'))} ｜ 自修 {_number(task.get('repairs'))}",
    ]
    usage = task.get("usage") or {}
    for key in ("codex", "dsh"):
        row = usage.get(key) or {}
        if row.get("available") is not True:
            lines.append(f"{key} · 暂无可归属用量")
            continue
        lines.append(f"{key} · {_short(row.get('quality'))} · 未缓存输入 {_number(row.get('input'))} "
                     f"缓存读 {_number(row.get('cached'))} 输出 {_number(row.get('output'))} "
                     f"调用 {_number(row.get('calls'))}")
    issues = []
    browser = evidence.get("browser")
    if isinstance(browser, dict):
        lines.append(f"浏览器 · {_number(browser.get('viewports'))} 个视口 ｜ 通过 {_number(browser.get('passed'))} "
                     f"失败 {_number(browser.get('failed'))} 跳过 {_number(browser.get('skipped'))}")
        issues.extend(v for v in browser.get("warnings") or [] if isinstance(v, str))
    if check.get("reason"):
        issues.append(check["reason"])
    for item in evidence.get("checks") or []:
        if isinstance(item, dict) and (item.get("ok") is False or item.get("status") in ("failed","skipped")):
            issues.append(f"{_short(item.get('id'), 32)} · {_short(item.get('summary') or item.get('reason'))}")
    issues.extend(v for v in (task.get("warnings") or []) if isinstance(v, str))
    lines.extend("需关注 · " + _short(v) for v in issues[:3])
    if len(issues) > 3:
        lines.append(f"另有 {len(issues)-3} 项，请查看任务详情")
    for item in (evidence.get("artifacts") or [])[:2]:
        if isinstance(item, str) and re.fullmatch(r"[\w./-]+", item) and not item.startswith("/") and ".." not in item:
            lines.append("证据 · " + _short(item, 150))
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task_id", type=str.upper)
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    if not re.fullmatch(r"T-[A-Z0-9-]{1,48}", args.task_id) or not 0 < args.port < 65536:
        parser.error("invalid task or port")
    url = f"http://127.0.0.1:{args.port}/api/supervision?task={args.task_id}"
    try:
        with build_opener(ProxyHandler({}), LocalOnly()).open(url, timeout=15) as response:
            print(render(args.task_id, json.load(response)))
    except (OSError, ValueError, TypeError, AttributeError) as exc:
        print(f"无法读取本机简报 · {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
