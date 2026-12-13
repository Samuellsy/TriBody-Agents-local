# 三体监工台实用版交付报告

## 功能入口

- **总览**：顶部保留 3 张额度卡与 3D 星盘；右侧新增可折叠「当前任务」面板（移动端自动堆叠），支持切换并发任务、查看项目/派单来源/执行者、真实阶段时间线、预估%、本任务实测消耗和异常；下方为可处理异常、待验收、最近任务表、待决策和上下文预警。
- **任务中心**：项目/状态/角色筛选、搜索、详情、交接摘要；保留原派单/回执/顾问闸门列表。新建任务可选择来源（手动、Codex→DSH、Antigravity→DSH、Codex 直接改），项目、预估分钟和派单建议会随表单本地计算。
- **成本分析**：按任务/项目查看输入、缓存读取、非缓存、输出、总量、额度消耗、耗时、返工、首次验收；补录实测用量表单；项目聚合和历史表；按当前筛选任务的执行者汇总完成量、实测耗时和返工。
- **模型管理**：复用现有额度/窗口/活动卡片，新增最近上下文、会话累计、缓存命中、近一小时额度趋势；上下文紧张或额度持续下降时提示开新会话并交接当前任务。
- **自动化**：可持久化监控阈值在「设置」；自动验收/自动返工开关与重试上限；启用后执行器结束时会自动跑一轮允许清单验收，也可手动一键运行；异常确认/暂时忽略。默认关闭，只提醒。
- **星盘**：原有节点胶囊、拖动、缩放和进度浮窗时间线保留；顶部任务条可切换任务。

## 数据来源与限制

- Token/缓存/上下文只来自**明确上报**的 API/CLI/执行事件，以及 `scripts/model_metrics.cjs` 允许采集的 `token_count`/数值字段；不读取提示词、原始日志或私人会话。
- 费率来自可选的 `data/config.json` 的 `pricing`；未配置时费用显示「未配置费率」，不生成价格或节省数字。缓存读取单独计费，不计入非缓存输入。
- 角色/阶段/返工 token 来自 `data/cost-events.jsonl`；执行开始/结束会记录额度快照，但账户差值只标为估算，且并发时不会假装是单任务精确值。
- 有效执行/等待/返工时长只由公开任务事件推算；缺少派单/结束事件时为 `unknown`，不精确计时。
- 上下文占用需要 collector 提供 `last_token_usage/context_window`；缺失时显示未知。会话累计单独展示，绝不冒充当前窗口。近一小时趋势至少 4 个样本且跨度 ≥10 分钟才显示。
- 自动验收只执行任务已有的、符合 `verify.py` 允许清单的检查；忽略前端命令、不调用付费模型、不写监工评审。程序验收单独标记为「非监工评审」。重复调用幂等，失败重试受上限约束。
- 派单建议是本地规则 + 当前额度；没有每来源 ≥3 个实测样本时不生成历史耗时对比。选择只记录到任务，不会启动外部客户端。
- 受限沙箱生成的 `.tmp-tests/suite-temp` 目录带 Windows 删除拒绝 ACL，会话内无法清除；它已被 `.gitignore` 忽略，普通终端可一条 `Remove-Item .tmp-tests -Recurse` 清掉。

## 修改

- 新增：`tribody/practical.py`；`tests/test_practical.py`、`tests/practical.cjs`、`tests/practical_browser.cjs`；本报告。
- 后端：`tribody/server.py`、`store.py`、`executor.py`、`__main__.py`；`scripts/model_metrics.cjs`、`scripts/verify_setup.py`。
- 前端：`web/index.html`、`cockpit.js`、`styles.css`、`i18n.js`、`model-usage.js`。
- 测试适配：`tests/test_tribody.py`、`tests/test_direct_launcher.py` 改用仓库内临时目录，避免沙箱临时 DACL 误报。
- 未改动现有 `data/`、真实配置、外部应用和全局规则；双中枢、监工证据、额度切换、3D 手势等原有未提交工作保留。

## 实测结果

- `python -m unittest discover -s tests -q`：**77 tests OK**（含 18 个新 practical 用例）。
- `node --test --test-isolation=none tests/model_metrics.cjs tests/model_usage.cjs tests/practical.cjs`：**34 pass / 0 fail**。
- `scripts/verify_setup.py`：**ok**，7 项检查全部通过。
- `scripts/privacy_audit.py`：**PASSED，70 files scanned，0 leaks**。
- `node --check`：cockpit/model-usage/i18n/orbit/model_metrics/model tests 全部通过。
- 合成数据实测：成本拆分示例总量 **155 tokens**（输入 120、缓存读取 40、非缓存 80、输出 35）；自动验收真实返回 **PASS**，第二次调用 **changed=0**，未写监工评审；无费率时费用为 **null**。
- `tests/practical_browser.cjs` 已按 `playwright channel msedge` 编写，默认 `http://127.0.0.1:8765/`，只读、支持拦截空数据；Edge 六页 Browser 已由 Codex 验收通过，本轮不再重复启动。

## 需要重启的进程

1. 在允许时重启当前 8765 监工台服务（`python -m tribody serve`），以加载新的 Python API、成本/异常/自动化逻辑。
2. **无需停止或重启现有 Node 采集器**：后端 `practical.context` 会独立读取旧版采集器缺失的 Astra 数值；采集器下次自然启动时也会输出新增字段。
3. 浏览器硬刷新（Ctrl+F5）以加载新的 `cockpit.js`、`styles.css`、`i18n.js`、`model-usage.js`。无需重启 3D 星盘以外的外部客户端。

## 同单缺口修正（Astra 上下文 / 旧采集器兼容）

- `web/model-usage.js` 的 `contextSummary()` 默认改为 **Astra**；collector 没有 Codex 上下文字段时，读取 `/api/state` 的 `practical.context.models.astra` 本机数值补充。DeepSeek 仅在确有上下文数据时显示，不再顶替 Astra 主视图；会话累计只作累计展示，绝不当作当前窗口占用。
- 新增 `tribody/codex_context.py`：Python stdlib 有界尾部读取 `event_msg/token_count`，只取 `model_context_window`、`last_token_usage.total_tokens`、`total_token_usage.{total_tokens,input_tokens,cached_input_tokens,output_tokens}` 与时间；当前占用按 `last_token_usage.total_tokens / model_context_window` 近似并标「估算」，缓存率按 `cached_input_tokens / input_tokens`。后台 15 秒 TTL 刷新，请求不阻塞、不启动外部进程，不保存/输出路径、原文、会话标识。
- `/api/state` 的 `practical.context` 同时提供 `astra`、`v4` 和 `models`，Astra 可用时置顶；来源严格限制为 loopback 客户端 + 真实本机 8765 服务 + 默认 `data/` + 本地 overlay + 非 demo/自定义数据。LAN 请求得到 `non_loopback_client`，`/api/context` 对 LAN 返回 403；默认调用 fail-closed。
- `scripts/model_metrics.cjs` 的 `parseCodexTokenEvent` 与 `normalizeActivity` 已支持上述纯数值结构和上下文字段，下一次采集器启动即生效，并保留最近一次非空的额度窗口。
- 执行器在真实本项目数据目录下，任务开始/结束会记录成对 Codex 数字快照；成本页只显示「会话估算」差值，并标注并发/切换/重置未知；无成对快照或累计回退时保持未知，不伪造任务归属。
- 成本页新增明确的费率入口说明：`data/config.json` → `pricing`（`currency` + `unit` + `rates`）；默认配置也带空的 `pricing` 占位，未配置时费用继续显示未知。

## 修正自测结果

- `python -m unittest discover -s tests -q`：**90 tests OK**（含新增合成 Codex 事件、LAN/loopback 门禁、估算差值/重置未知用例）。
- `node --test --test-isolation=none tests/model_metrics.cjs tests/model_usage.cjs tests/practical.cjs`：**36 pass / 0 fail**。
- `scripts/privacy_audit.py`：**PASSED，72 files scanned，0 leaks**。
- `scripts/verify_setup.py`：**ok**，健康检查、demo 隔离、API、inbox、静态资源全部通过。
- 合成隐私断言：响应与解析结果不含 `PRIVATE` 内容、真实 home 路径或 `rollout` 标识；LAN `/api/state` 的 context 为空，`/api/context` 为 403。
- Edge 六页 Browser 已由 Codex 验收通过；本轮按要求不再多轮验收。未修改真实 `data/`、真实配置或进程，未推送。
