# 双中枢派单与阶段进度 · 交付报告

## 入口

- **Codex → DSH**：`python -m tribody dispatch --exec dsh --initiator codex --prompt-file brief.txt --run --wait`
  - 任务视图：Hub Astra / 执行 DeepSeek / 监工 Carbon + Opus。
- **Antigravity / Neon → DSH**：
  - 通用 CLI：`python -m tribody dispatch --exec dsh --initiator antigravity --prompt-file brief.txt --run --wait`
  - Neon 别名：`--initiator neon`，入库统一为 `antigravity`。
  - 项目内快捷入口：`bin\neon-dispatch.cmd --prompt-file brief.txt`，自动带 `--initiator antigravity --run --wait`。
  - 任务视图：Hub Neon / 执行 DeepSeek / 监工 Astra + Opus。
- **常规 hub → dsh**：不带 `--initiator`，保持原有行为。
- **来源持久化**：任务字段 `initiator`/`executor`、派单历史 JSONL、回执事件、`/api/state` 与 `/api/orbit` 均带来源；API 支持 `POST /api/tasks`（`initiator`/`executor`）、`POST /api/dispatches`、`POST /api/tasks/update`（`report` 公开阶段结论）、`POST /api/tasks/review`（显式评审证据）。
- **并发切换**：`/api/state?task=T-XXXXXX` 选择查看；默认最近在执行的一单，已完成或失效选择自动回落到其它执行中任务。轨道顶部任务条与进度浮窗都可切换。
- **阶段上报**：`python -m tribody task update T-XXXXXX --stage review --progress 89 --report "自测通过，等待验收"`。
- **监工**：分配监工只表示分工；只有 `record_supervisor_review` / `/api/tasks/review` 记录公开证据后才显示“已审核”。程序校验、回执 SHA-256 不算监工评审，也不会自动调用任何付费模型。
- **额度按钮**：只切换本地查看的模型额度，不改变 `data/config.json`、实际派单来源或任务角色。

## 前端

- 星球名称右侧新增角色色状态胶囊：执行中带轻呼吸工作点，空闲淡化。
- 模型名下常驻 2px 细进度条；阶段色：开发/自测、待验收、完成，返工为橙色。
- 点击胶囊打开深色半透明浮窗：预估百分比、最近 3 条公开时间线、展开全部、任务切换；浮窗按视口边缘夹取，不进入星球拖动/点击/缩放手势。
- 进度带：接单 5 / 分析 15 / 开发 30–65 / 自测 65–85 / 待验收 85–99 / 验收完成 100；返工橙色且可回退；空闲不生成进度。
- 时间线只使用任务公开事件与显式阶段结论，不读取原始日志、推理或私密内容。
- 兼容旧服务：`web/orbit.js` 在缺少 `task_scope`/`task_progress` 时按任务记录生成单任务回落视图；旧版服务重启后才会提供完整双来源与并发切换。

## 验证数字

- Python：`Ran 55 tests ... OK`，55/55 通过（临时数据目录；未写真实 `data/`）。
- Node：`node --test --test-isolation=none tests/model_metrics.cjs tests/model_usage.cjs` → **29/29 通过**。
- JS 语法：`node --check` 全部改动脚本通过。
- 静态前端断言（Python 测试内）：双来源、任务条、胶囊、进度条、浮窗、`taskQuery`/切换事件均已接线。
- 新增浏览器回归：`tests/dual_hub_browser.cjs`（双来源并存、切换、进度、浮窗展开、拖拽/缩放、监工待评审）。

## 限制（未声称通过）

- 本会话运行环境禁止浏览器子进程使用命名管道。`node --test tests/...`、`node tests/model_panel_browser.cjs`、`node tests/orbit_drag.cjs`、`node tests/dual_hub_browser.cjs` 均因 Edge/Playwright `spawn EPERM` 或 `--remote-debugging-pipe` 被沙箱拒绝，**未完成真实浏览器执行**；静态与 Node 逻辑测试已通过。需要在非受限会话重跑上述浏览器命令。
- 未重启本机 8765 服务；当前旧进程的 API 还没有双来源 `task=` 查询。前端已做旧服务回落，完整效果需按项目正常方式重启服务后查看。
- 未修改 `data/config.json`、未提交、未推送、未调用任何模型、未写真实服务数据。