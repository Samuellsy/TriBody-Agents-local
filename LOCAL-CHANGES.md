# 本地定制说明（相对上游 AFangTeam/TriBody-Agents）

这个仓库是 TriBody Agents 的**本地定制副本**，不是上游 fork。

- 上游：https://github.com/AFangTeam/TriBody-Agents （MIT）
- 安装方式：下载 release zip 解压到 `%USERPROFILE%\TriBody-Agents`，非 git clone

## 改了什么

1. `web/styles.css`
   - 全站字体改为 `"Microsoft YaHei", "微软雅黑"`，包括原来 29 处等宽字体（`ui-monospace / Menlo`）。
   - 正文加 `font-variant-numeric: tabular-nums`，雅黑下列宽不跳。
   - 末尾追加本地定制块：隐藏首屏 `.hero-header` 与 `#routingBanner`（要恢复就删掉那两行）。
2. `data/config.json`
   - 三角色：Hub = Antigravity Gemini 4 Neon、Executor = DeepSeek Harness 子 agent、Advisor = Antigravity Claude Opus 5.5。
   - 顾问三关口、5h 限 3 次、30% 熔断；五条红线；`interview_completed: true`。
3. `.gitignore`：`data/` 改为 `data/*` + `!data/config.json`，只放配置入库、运行状态不入库。
4. `web/orbit.js` + `web/styles.css`（三体轨道摆法）
   - 黄球（Advisor）固定在顶部，座位高度按视口实时求解，永不裁切、不压蓝球。
   - 绿球（Executor）平时沿轨道持续绕蓝球（Hub）公转，约 64 秒一圈。
   - 竖向取景由 `h/3.18` 放宽到 `h/4.15`，短屏 / 宽屏下黄球不会被切掉。
   - 首页 `#orbitMount` 的星盘改用全屏 `/orbit` 同规格高度（`clamp(460px,72vh,860px)`），不再是 340px 扁条。
   - 标签避让：黄球/绿球标签同在一侧时，Hub 标签优先落到另一侧（实在放不下才退回同侧）。
   - 标签稳定：座位放下后只要没碰球/别的标签/工具栏就不再重排；必须换位时优先就近座位。Hub 避让要等同侧状态稳定 1.2 秒才触发，换过去后不会自己跳回来。
6. `web/index.html` + `web/styles.css`（顶部栏折叠进左侧边栏）
   - 品牌/实时状态/模型 HUD/六个标签页/工具按钮全部收进左侧 252px 固定栏，桌面用两列 grid，正文仍在右侧滚动。
   - ≤980px 自动回落成顶部横条（品牌+状态+HUD 一行，标签页横向滚动，按钮换行），手机不挤压内容。
   - 模型 HUD 气泡改为从侧栏右侧弹出；手机上按视口宽度收窄，不会出屏。
7. `bin/tribody-desktop.ps1` + 桌面图标（`三体监工台.lnk`）
   - 双击直接用隐藏窗口启动 `python -m tribody serve --open`，不再轮询端口：服务端绑定好监听端口的那一刻自己打开 http://127.0.0.1:8765/。
   - `serve --open` 会先探 `/api/health`：已经在跑就只把页面打开（不会起第二个服务，Windows 的 SO_REUSEADDR 也不会打架），并直接退出。
   - Python 解析顺序：`TRIBODY_PYTHON` → DSH 内置 python → Codex 内置 python → PATH 的 python（自动跳过 WindowsApps 空壳）。
   - 图标必须放在仓库目录之外：本仓库目录带沙箱 ACL（Everyone 的 Deny ACE），资源管理器读不出目录内的 .ico，快捷方式会退化成白纸图标；放到 AppData 就正常。
   - 启动脚本不再用 Start-Process 的 ExitCode 判断成败（PS 5.1 下该值恒为空），改为探一次 /api/health 决定是否弹失败提示；页面仍由服务端 --open 打开。
   - 端口默认读 `data/config.json` 的 `server.port`；服务日志在 `%LOCALAPPDATA%\TriBody\serve.log` 与 `serve.err.log`。
   - 桌面图标定稿为「三体连线」方案：母版 `bin/tribody-icon-b.png`；实际给快捷方式用的是 `%LOCALAPPDATA%\TriBody\tribody.ico`（BMP 多尺寸 16–256）。

8. `web/styles.css`（orbit-first 详情卡）
   - 新版全屏星盘布局里，点角色弹出的 `.orbit-card` 原来还是普通块级元素：在满屏轨道层里被拉成 100% 宽的横条、压在上方额度卡下面、又被左侧 rail 裁掉。
   - 现改成左下角浮层：宽 340px（窄屏自适应）、最大高 58vh 可滚动、z-index 66（在工具栏之上、额度卡/rail 之下）、内部统计改两列。

## 换一台机器用（例如笔记本）

1. `git clone` 本仓库，`cd` 进去。
2. 装 Python 3.10+（Windows 上别用微软商店的空壳桩）。
3. `python -m tribody init` 生成属于这台机器的 `data/`，然后用仓库里的 `data/config.json` 覆盖它。
4. 改掉两处写死的本机路径：
   - `data/config.json` → `executors.dsh.command[0]`（默认指向 `%USERPROFILE%\TriBody-Agents\bin\dsh-headless.cmd`）
   - `bin/dsh-headless.cmd` 里 DSH 的安装路径
5. `python -m tribody serve`，打开 http://127.0.0.1:8765/

## 注意

- `data/` 里除 `config.json` 外都是本机遥测（额度、会话、派单事件），**不要跨机器同步**，旧数字会被当成当前值。
- 额度跟 Antigravity / DeepSeek 账号走，两台机器读到的是同一份账号用量。
- 上游出新版时：重新解压覆盖，再把 `web/styles.css` 的两处定制和 `data/config.json` 重放回去。

## 双来源直派 DSH

两种来源都走项目内同一个派单入口，并在任务、派单历史、界面和回执里持久化来源；不会修改全局配置或 `data/config.json` 的日常角色。

- **Codex 聊天直派**：`python -m tribody dispatch --exec dsh --initiator codex --prompt-file brief.txt --run --wait`
- **Antigravity / Neon 聊天派单**：`python -m tribody dispatch --exec dsh --initiator antigravity --prompt-file brief.txt --run --wait`
  - `--initiator neon` 是等价的别名，入库统一为 `antigravity`。
  - 项目内快捷入口：`bin\neon-dispatch.cmd --prompt-file brief.txt`（可加 `--workspace`、`--verify-cmd`）；它会自动带 `--initiator antigravity --run --wait`。
- 普通 `hub -> dsh` 派单不带 `--initiator`，沿用原配置。

任务级角色视图：Codex 来源为 Hub Astra / 执行 DeepSeek / 监工 Carbon + Opus；Neon 来源为 Hub Neon / 执行 DeepSeek / 监工 Astra + Opus。并发任务默认显示最近在执行的一单，可在轨道顶部任务条或进度浮窗切换。监工组标识只表示分工：只有显式记录公开证据的评审才显示“已审核”，程序校验通过不等于监工评审，也不会自动调用付费模型。

本机 DSH 启动脚本在直派时使用标准输入读取任务。可选的 `data/dsh-headless.local.yml` 只保存本机模型路由、凭据引用名称和 DSH 支持的认证开关，不写入密钥。该文件不入库，换机时需按新设备的桌面模型配置重新设置。直派会等待回执。

阶段进度来自真实任务阶段与公开事件：接单 5 / 分析 15 / 开发 30–65 / 自测 65–85 / 待验收 85–99，验收完成才 100；返工为橙色并可回退。上报公开阶段结论：
`python -m tribody task update T-XXXXXX --stage review --report "自测通过，等待验收"`。
