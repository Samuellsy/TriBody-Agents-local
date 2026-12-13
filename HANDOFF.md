# 交接说明 · TriBody 本地版（2026-12-14 02:10 快照）

换一台电脑开工前先读这份；Codex 的原始会话在 [`docs/codex-sessions/`](docs/codex-sessions/README.md)。

## 0. 一句话状态

当前代码是 Codex 昨晚主导的「orbit-first 全屏星盘控制台 + 验收/监工/记账引擎」的最新快照，另有 DSH 会话补的若干修复。

已验证（提交时）：

| 检查 | 命令 | 结果 |
|---|---|---|
| Python 单测 | `python -m unittest discover -s tests -p 'test_*.py'` | **126 OK（1 skipped）** |
| Node 单测 | `node --test --test-isolation=none tests/model_metrics.cjs tests/model_usage.cjs tests/practical.cjs` | **36 pass / 0 fail** |
| 真实 Edge 浏览器验收 | `node tests/browser_acceptance.cjs --url http://127.0.0.1:8765/ --fixture synthetic` | **96/96**（1280×720 / 1366×768 / 1920×1080） |

> 浏览器验收**不需要 Playwright**，脚本自己拉起 Edge 走 CDP。

## 1. 新机器 5 步跑起来

```powershell
git clone https://github.com/Samuellsy/TriBody-Agents-local.git
cd TriBody-Agents-local
# 1) Python 3.10+（别用微软商店空壳）
python -m tribody init
# 2) 用仓库里的配置覆盖生成的配置
copy data\config.json <生成的 data 目录>\config.json
# 3) 改掉本机路径：data/config.json 里 executors.dsh.command[0]、bin/dsh-headless.cmd 里的 DSH 路径
# 4) 启动
python -m tribody serve --open        # → http://127.0.0.1:8765/
# 5) 可选：桌面快捷方式（Windows）
bin\tribody-desktop.ps1               # 双击运行；脚本里的 Python 候选路径可能要按新机器改
```

## 2. Codex 做到哪了（按他最后确认的开发顺序）

| 优先级 | 内容 | 状态 | 证据 |
|---|---|---|---|
| P0 | 自动验收引擎与派单流程打通 | ✅ 已实现 | `tribody/acceptance.py`、`supervision.py`；`tests/test_supervision.py::AcceptanceTests`（dispatch / automation 两条路径都跑 profile） |
| P0 | 任务级精确 Token 记账 | ✅ 已实现 | `tribody/usage.py`；`UsageTests`（Codex 回合用 token_count 差值、DSH 唯一会话不重复计） |
| P0 | 前端真实浏览器验收与证据 | ✅ 已实现并跑通 | `tests/browser_acceptance.cjs`（Edge CDP）；本机 96/96，产出 JSON + 27 张截图 |
| P1 | DSH 自主修复 / 无效循环检测 | ✅ 已实现 | `tribody/repair.py`；`RepairTests`（重复指纹、无进展、同执行者限制） |
| P1 | 精简主控验收报告 | ✅ 已实现 | `scripts/review_brief.py`；`tests/test_review_brief.py` |
| P1 | 全局规则优化 | ⚠️ 不在仓库 | 写在原机 `%USERPROFILE%\.codex\AGENTS.md`，换机器要手动带 |
| P2 | 历史通过率与成本预测 | 🟡 部分 | `supervision.py` 已有 `pass_rate` / `avg_fee` / 评分排序；**没有独立的预测接口或页面** |
| P2 | 智能派单建议 | ✅ 已实现 | `practical.recommend_dispatch`（本地规则 + 当前额度，不调模型） |

## 3. Codex 最后停在哪（原话）

最后一轮会话（`codex-20261214-0028`）结束前他说：

> 「DSH 已写入验收引擎、浏览器检查脚本和任务记账模块，还在自测。当前配置把自动付费返工设为关闭……」
>
> 「我在本机跑通了全部 106 项 Python 测试。新浏览器脚本也生成了四组证据，但有两项失败，集中在小窗口切换右下任务详情时的位置变化。脚本写完报告后还没有退出。我会修正前端位移，并把脚本退出、成本汇总和首验统计的问题集中交回 DSH。」

**现状**：这三件事现在都已落地——浏览器验收 96/96（含 `recent_detail_opens`、`current_panel_no_jump`、`dock_keeps_stage_center`、`esc_*`、`rail_*`），脚本正常退出并写出报告。也就是说他提到的最后一批失败已经被后续 DSH 会话修掉了。

## 4. 真正还差什么（明天优先）

1. **真实数据闭环没跑过**：所有验收都用 `--fixture synthetic` 的合成快照。真实 `data/` 上从「派单 → 执行 → 自动验收 → 失败返工 → 再验收」整轮还没人跑过。这是最大的未知，建议第一件事做。
2. **成本汇总 / 首验统计要拿真实任务核对**：合成数据算对了，真实 `data/cost-events.jsonl`、`data/tasks.json` 上的数值没对过账。
3. **P2 的「预测」只到评分层**：`supervision.py` 有通过率/费用均值参与排序，但没有对外展示或 API；需要的话再补。
4. **换机器要改的本机绑定**：`data/config.json` 的执行器路径、`bin/dsh-headless.cmd`、`bin/tribody-desktop.ps1` 里的 Python 候选路径、桌面 .ico 的位置（见下条）。
5. **图标必须在仓库目录之外**：本仓库目录带沙箱 ACL（`Everyone` 的 Deny ACE），资源管理器读不出目录内的 `.ico`，快捷方式会退化成白纸。当前可用图标在 `%LOCALAPPDATA%\TriBody\tribody.ico`。

## 5. 这次快照里 DSH 侧的改动

- 星盘：黄球（Advisor）固定在顶部、绿球（Executor）绕蓝球公转（约 64s 一圈）、竖向取景 `h/4.15`、首页星盘放大到全屏页同规格（`clamp(460px,72vh,860px)`）。
- 标签：同侧时 Hub 标签避到另一侧；座位稳定（没碰到东西就不重排，Hub 避让等 1.2s 确认）。
- orbit-first 详情卡：点角色弹出的 `.orbit-card` 从满屏横条改成左下角 340px 浮层（可滚动、z-index 66、窄屏自适应）。
- 桌面入口：`python -m tribody serve --open`（服务端自己开浏览器，`/api/health` 探测避免起第二个服务）；桌面快捷方式 + 三体连线图标（16–256 多尺寸 ICO）。
- 额度卡片对齐（旧布局）：卡片 flex 纵向、环图 `flex:1`、头部单行省略号。

## 6. 代码地图（新版）

| 层 | 文件 |
|---|---|
| 后端引擎 | `tribody/acceptance.py`、`supervision.py`、`repair.py`、`usage.py`、`practical.py`、`public_progress.py`、`task_scope.py`、`codex_context.py` |
| 服务 | `tribody/server.py`、`store.py`、`executor.py`、`verify.py`、`__main__.py` |
| 前端 | `web/index.html`（orbit-first：rail + 顶部额度 + 右 dock + workspace 弹窗）、`web/cockpit.js`、`web/orbit.js`、`web/styles.css`、`web/task-view.js`、`web/model-usage.js` |
| 测试 | `tests/test_*.py`（Python）、`tests/*.cjs`（Node）、`tests/browser_acceptance.cjs`（Edge CDP） |
| 记录 | `docs/codex-sessions/`（Codex rollout gzip）、`DUAL-HUB-REPORT.md`、`PRACTICAL-REPORT.md` |

## 7. 提交时仍在活动的会话

提交时（约 02:10）另一个 DSH 会话仍在改 `tribody/supervision.py`、`executor.py`、`usage.py`、`server.py`、`tests/test_supervision.py`。本快照提交前跑过上面三条验证命令，全绿；如果你在这之后继续改，先跑一遍再提交。

## 8. 注意

- `data/` 只有 `config.json` 入库，运行态（任务、额度、会话）不入库，换机器是干净的。
- `tmp-frontend-check/`、`.tmp-tests/` 是临时产物，不进仓库。
- 本机 8765 服务可能是旧进程（新代码要重启才生效）。