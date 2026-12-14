"""Short, human-readable task names derived from a dispatch brief.

This is a deterministic local summariser: it keeps the actionable head of the
brief (the part before the quoted "user said ..." verbatim) and trims it to a
single line. It never invents facts and costs nothing to run.
"""

from __future__ import annotations

import re

# Everything after these markers is the verbatim request, not the task intent.
_QUOTE_MARKERS = (
    "用户原话",
    "用户说",
    "原话是",
    "原话",
    "用户要求原话",
    "the user said",
    "user said",
    "verbatim",
)

_SENTENCE_SPLIT = re.compile(r"[。！？!?；;]")
_TRIM = "，。、；：,;:·-— \t\"'「」"

DEFAULT_LIMIT = 26


_BRIEF_TEMPLATE_LABELS = ("任务", "轮次", "执行者", "工作目录", "实际执行者", "产物版本")
_BRIEF_FIELD = re.compile(
    r"^[-*•]?\s*(任务编号|任务名称|任务目标|任务|目标|需求|标题)\s*[:：]\s*(.+)$"
)


def is_brief_template(text: str) -> bool:
    """True for the bare template row some briefs open with.

    e.g. "任务 / 轮次 / 执行者 / 工作目录：" carries no task name at all.
    """
    core = re.sub(r"[\s/、，,|｜:：\-#*•]+", "", str(text or ""))
    if not core:
        return True
    labels = [tok for tok in _BRIEF_TEMPLATE_LABELS if tok in core]
    if len(labels) < 2:
        return False
    return len(core) <= sum(len(tok) for tok in labels) + 2


def title_from_brief(brief: str, limit: int = 80) -> str:
    """Pick the task name out of a dispatch brief.

    Antigravity's standard brief opens with the template row above, so the
    first line is not a task name. Prefer the explicit "任务编号：…" /
    "任务目标：…" field, then the first heading/line after the template row.
    """
    lines = [re.sub(r"\s+", " ", line).strip() for line in str(brief or "").splitlines()]
    lines = [line for line in lines if line]
    if not lines:
        return ""
    body = [line for line in lines if not is_brief_template(line)] or lines

    def clip(value: str) -> str:
        value = value.strip(_TRIM)
        return value[:limit].rstrip(_TRIM) + ("…" if len(value) > limit else "")

    for raw in body:
        line = re.sub(r"^#{1,6}\s*", "", raw)
        match = _BRIEF_FIELD.match(line)
        if not match:
            continue
        value = match.group(2).strip(_TRIM)
        if value and not is_brief_template(value):
            return clip(value)
    for raw in body:
        line = re.sub(r"^#{1,6}\s*", "", raw).strip(_TRIM)
        if not line or line.endswith(("：", ":")):
            continue
        return clip(line)
    return body[0][:limit]


def summarize_task_title(title: str, limit: int = DEFAULT_LIMIT) -> str:
    """Return a one-line task name, falling back to the original text."""
    text = re.sub(r"\s+", " ", str(title or "")).strip()
    if not text:
        return ""
    if is_brief_template(text):
        return ""
    # Drop a leading ticket number ("# 8788 …") so the name starts with meaning.
    text = re.sub(r"^[#＃]\s*\d+[\s、.．:：-]*", "", text).strip()

    lowered = text.lower()
    for marker in _QUOTE_MARKERS:
        idx = lowered.find(marker)
        if idx > 0:
            text = text[:idx]
            break
    text = text.strip(_TRIM)
    if not text:
        return str(title or "").strip()[:limit]

    head = _SENTENCE_SPLIT.split(text)[0].strip(_TRIM) or text
    if len(head) > limit:
        head = head[:limit].rstrip(_TRIM) + "…"
    return head