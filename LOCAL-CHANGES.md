# 本地定制说明（相对上游 AFangTeam/TriBody-Agents）

这个仓库是 TriBody Agents 的**本地定制副本**，不是上游 fork。

- 上游：https://github.com/AFangTeam/TriBody-Agents （MIT）
- 安装方式：下载 release zip 解压到 `C:\Users\ADMIN\TriBody-Agents`，非 git clone

## 改了什么

1. `web/styles.css`
   - 全站字体改为 `"Microsoft YaHei", "微软雅黑"`，包括原来 29 处等宽字体（`ui-monospace / Menlo`）。
   - 正文加 `font-variant-numeric: tabular-nums`，雅黑下列宽不跳。
   - 末尾追加本地定制块：隐藏首屏 `.hero-header` 与 `#routingBanner`（要恢复就删掉那两行）。
2. `data/config.json`
   - 三角色：Hub = Antigravity Gemini 4 Neon、Executor = DeepSeek Harness 子 agent、Advisor = Antigravity Claude Opus 5.5。
   - 顾问三关口、5h 限 3 次、30% 熔断；五条红线；`interview_completed: true`。
3. `.gitignore`：`data/` 改为 `data/*` + `!data/config.json`，只放配置入库、运行状态不入库。

## 换一台机器用（例如笔记本）

1. `git clone` 本仓库，`cd` 进去。
2. 装 Python 3.10+（Windows 上别用微软商店的空壳桩）。
3. `python -m tribody init` 生成属于这台机器的 `data/`，然后用仓库里的 `data/config.json` 覆盖它。
4. 改掉两处写死的本机路径：
   - `data/config.json` → `executors.dsh.command[0]`（默认指向 `C:\Users\ADMIN\TriBody-Agents\bin\dsh-headless.cmd`）
   - `bin/dsh-headless.cmd` 里 DSH 的安装路径
5. `python -m tribody serve`，打开 http://127.0.0.1:8765/

## 注意

- `data/` 里除 `config.json` 外都是本机遥测（额度、会话、派单事件），**不要跨机器同步**，旧数字会被当成当前值。
- 额度跟 Antigravity / DeepSeek 账号走，两台机器读到的是同一份账号用量。
- 上游出新版时：重新解压覆盖，再把 `web/styles.css` 的两处定制和 `data/config.json` 重放回去。
