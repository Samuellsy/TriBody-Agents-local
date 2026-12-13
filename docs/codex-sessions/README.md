# Codex 会话记录（rollout 导出）

本目录是从本机 `~/.codex/sessions/` 导出的 Codex 会话记录（JSONL，gzip 压缩）。

## 文件

| 文件 | 会话时间（本机） | 大小 | 内容概要 |
|---|---|---|---|
| `codex-20261211-0307.jsonl.gz` | 12-11 03:07 | 45 KB | 一次 `cast.py` 探针会话（写入 probe.txt），可忽略 |
| `codex-20261213-1127.jsonl.gz` | 12-13 11:27 | 86 KB | 只读巡检（字体/配置/采集器） |
| `codex-20261213-2358.jsonl.gz` | 12-13 11:31 → 23:58 | 3.6 MB | 当天主线：双中枢、实用版、派单/验收规则、侧栏与星盘改版 |
| `codex-20261214-0028.jsonl.gz` | 12-14 00:28 → 01:53 | 1.5 MB | 最后一轮：验收引擎、浏览器证据、token 记账，结束前卡在浏览器细节 |

## 说明

- 为减小体积，消息里内联的图片（`data:image/...;base64,...`）已替换成 `<image-data-omitted>`；文字、工具调用、工具输出完整保留。
- 原始未裁剪文件仍在原机器的 `%USERPROFILE%\.codex\sessions\2026\12\...`，需要看原图时去原机取。

## 怎么读

每行一个 JSON 对象：

```json
{"timestamp":"2026-12-13T17:53:08Z","type":"response_item","payload":{...}}
```

- 用户消息：`payload.type == "message"` 且 `payload.role == "user"`（内容在 `payload.content[].text`）
- 助手消息：同上，`role == "assistant"`
- 工具调用：`payload.type == "function_call"`（`payload.name` / `payload.arguments`）
- 工具输出：`payload.type == "function_call_output"`，或 `type == "event_msg"`

快速检索：

```bash
zgrep -a '"role":"user"' docs/codex-sessions/*.gz | head
zgrep -a 'update_plan\|接受\|验收' docs/codex-sessions/codex-20261214-0028.jsonl.gz | head
```

或用 Python：

```python
import gzip, json
for line in gzip.open("docs/codex-sessions/codex-20261214-0028.jsonl.gz", "rt", encoding="utf-8"):
    obj = json.loads(line)
    p = obj.get("payload") or {}
    if obj.get("type") == "response_item" and p.get("type") == "message" and p.get("role") == "user":
        print(obj["timestamp"], "".join(c.get("text","") for c in p.get("content") or [])[:200])
```

只想知道"做到哪、剩什么"，直接看仓库根目录的 [`HANDOFF.md`](../HANDOFF.md) 就够了，那里已经按 P0/P1/P2 整理过。