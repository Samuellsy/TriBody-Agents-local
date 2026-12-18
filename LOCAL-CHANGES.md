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

## 2026-12 换机到本机后的落地改动（DSH 执行链打通）

上游方案没变：**Hub = Antigravity · Gemini 4 Neon，Executor = DeepSeek Harness 子 agent，Advisor = Antigravity · Claude Opus 5.5**。下面只是让 Executor 在本机真能跑。

1. `bin/dsh-headless.cmd`（本机重写）
   - 走 `node` + npm 全局包，路径全部取自环境变量：`%ProgramFiles%\nodejs\node.exe "%APPDATA%\npm\node_modules\@deepseek-ai\dsh\lib\bin.js" headless %*`
   - 启动时 `call ..\data\dsh-env.cmd` 注入 `XTHK_API_KEY`（该文件被 `data/*` 忽略，不进 git）
2. `data/dsh-env.cmd`（本机生成，**不提交**）
   - 只含一行 `set "XTHK_API_KEY=..."`，取自 `~/.dsh/.credentials.yaml` 的 `refs.XTHK_API_KEY`
3. `~/.dsh/profiles/headless/cordis.patch.yml`（DSH 侧，不在本仓库内；备份为 `cordis.patch.yml.bak-tribody`）
   - 加 `llm-pi-ai` 的 `providers.xthk`（`baseURL: https://keypool.xthktech.cn/v1`，`apiKeyEnv: XTHK_API_KEY`）
   - `agent-default-model` 从内置 `deepseek-official / deepseek-flash` 改为 `xthk / deepseek-v4.1-flash`，`reasoningEffort: high`
   - 原因：headless profile 默认走内置 `deepseek-official` 路由，需要 `DEEPSEEK_API_KEY`；本机那把已失效（401）。桌面 GUI 本来就走 xthk 专属 keypool，headless 对齐后即可用同一套凭据。
4. `scripts/serve_detached.py` + `serve-bg.cmd`（本机新增）
   - `DETACHED_PROCESS` 方式拉起 `python -m tribody serve`，日志写 `logs/serve.log`；避免服务挂父控制台被 Ctrl+C 带死。
5. `scripts/launch_gui.py` + `启动三体.cmd` + 桌面快捷方式（本机新增）
   - `launch_gui.py`：端口探活 → 没起就 detached 拉起 → 等健康 → 打开浏览器，可重复双击；`--no-open` 只起服务不开浏览器。
   - 桌面：`Tribody工作台.lnk`（目标直接是 `pythonw.exe` + `scripts/launch_gui.py`，图标 `%LOCALAPPDATA%\TriBody\tribody.ico`）、`三体 3D 星盘.url`（直达 `/orbit`）。
   - **为什么要绕过 .cmd**：快捷方式直接指向 `启动三体.cmd` 时，Windows 会弹「打开文件 - 安全警告 / 无法验证发布者」，因为批处理没有数字签名。改成 `pythonw.exe` 后不再弹，也没有控制台窗口。
   - **图标为什么放 `%LOCALAPPDATA%`**：`IconLocation` 指向仓库里的深层 D: 路径（127 字符）时 Shell 解析失败，退化成白纸图标；同一份 ico 放到 48 字符的短路径后立即正常。
   - 开机自启：**故意不做**（用户要求"点开才启动"）。曾建过启动文件夹项 `TriBody工作台 后台服务.lnk`，2026-12-14 已删除；现在唯一入口是桌面快捷方式。
   - 上游自带的 `bin/tribody-desktop.ps1` 走 `Start-Process`，在本机会撞上重复的 `NO_PROXY/no_proxy` 环境变量而报错，所以本机用 Python 版启动器。
6. `bin/codex-exec.cmd`（本机新增）
   - 解析 `%APPDATA%\npm\codex.cmd`，`data/config.json` 的 `executors.codex.command` 指向它（上游写死的是 `上一台机器的 codex.exe 绝对路径`，本机不存在）。

### 与上游同步记录（2026-12-14）

- `git merge --ff-only origin/main`：`1a723e4` → `42a9ce7`（+2 commits：Codex 监督层、orbit-first 监工台 + acceptance/supervision 引擎，79 文件 +24k 行）。
- 本地改动先 `git stash -u` 再快进，`stash pop` 自动合并成功：`data/config.json`（保留本机执行器路径 + 上游新增 codex 模板）、`LOCAL-CHANGES.md`、`bin/dsh-headless.cmd`。
- 同步后 `data/config.json` 里的 `executors.codex.command[0]` 原为 `上一台机器的 codex.exe 绝对路径`（无效），已改为本机包装器。

### 本机验证记录

- `python -m tribody dispatch --from hub --to executor --exec dsh --run --wait "…"`
  → `ok: true, returncode: 0, state: done_unverified`，日志 `data/runs/RUN-C0BC9F99.log` 内容为 `OK`
- 直接 `bin\dsh-headless.cmd "只回复两个大写字母：OK"` → `OK`
- 同步后：`python -m unittest discover -s tests` **126 项 OK**；`scripts/verify_setup.py` 7/7 通过；`scripts/privacy_audit.py` **0 泄漏（87 文件）**
- 双击 `启动三体.cmd` 冷启动实测：`TriBody: starting server ... → opening http://127.0.0.1:8765/`，服务健康

## 2026-12-14 界面与「执行过程」增强（本机改动，未提交上游）

1. **侧栏**（`web/cockpit.js`）
   - 去掉 `railToggle` 的悬浮提示（原来会浮出「展开侧栏 / 收起侧栏」气泡），只保留 `aria-label` 供读屏。
   - 侧栏展开后，点击 `#rail` 以外任意位置自动收起。
2. **星盘轨道**（`web/orbit.js`）
   - `mainOrbit` 半轴从 `2.56 × 0.88` 放宽到 `3.10 × 0.92`，Z 幅度 1.46 → 1.52，绿色 Executor 星球轨道明显变宽。
3. **执行过程实时流**（`tribody/executor.py` + `tribody/server.py` + `web/orbit.js` + `web/styles.css`）
   - 执行器改走 `dsh headless --json`，把 NDJSON 事件（会话建立 / 开始一轮 / 开始一步 / 模型文本 / 完成一步 · token / 结束一轮 / 完成）边跑边写入 `data/runs/<run_id>.events.jsonl`。
   - 用 `Popen` 逐行读取并 flush，所以**运行中就能看到进度**，不是等跑完才出。
   - `/api/state` 新增 `run_trace`（最新一次运行的最后 14 条事件，含 `active` 标记）。
   - 前端在 Executor 标签正下方渲染「执行过程」面板，跟随标签移动，活动态有脉冲点。
   - 面板只显示**最近 3 步**（`TRACE_STEPS = 3`）。
   - 三个角色各有面板：Executor 显示模型事件流；Hub / Supervisors 显示各自的**派单 / 回执 / 请示**记录（`/api/state` 的 `orbit.events`，30 分钟内、最多 3 条）。中枢与监工的模型跑在 TriBody 之外，所以它们的"动作"用派单流水表示；没有近期动作时面板自动隐藏。
   - 兼容性：`--json` 只对 `bin/dsh-headless.cmd` / `dsh` / `bin.js` 这类启动器注入，配置可用 `executors.dsh.event_stream: false` 关掉；`tests/test_direct_launcher.py` 已显式关掉以继续测旧传输路径。
   - 新增 `tests/test_event_stream_trace.py` 覆盖事件解析与落盘（stub 执行器，无模型调用）。

### 验证

- `python -m unittest discover -s tests` → **132 项 OK**（原 130 + 新增 2）
- `scripts/verify_setup.py` → 7/7；`scripts/privacy_audit.py` → PASSED（91 文件 0 泄漏）
- 真实派单实测：运行中 `run_trace.active = true`，磁盘已有 3 条事件；结束后面板显示 7 条（含模型思考文本与 token 用量）

## 品牌名改为「Tribody三体工作台」（2026-12-14）

- `web/i18n.js`：`brand` 中文 → `Tribody三体工作台`，英文 → `Tribody Workbench`
- `web/index.html` / `web/orbit.html` / `web/widget.html`：页面 `<title>` 与 iOS `apple-mobile-web-app-title` 同步
- `web/manifest.webmanifest`：`name` = `Tribody三体工作台`，`short_name` = `Tribody工作台`（PWA 安装名）
- 侧栏折叠态品牌字缩为 `Tribody`（展开后仍显示全名由 i18n 提供），桌面快捷方式同步改名为 `Tribody三体工作台.lnk`
- 注意：`brand` 是 i18n 字典值，改这里会同时影响顶部标题与 PWA 名称，避免两处不一致

## 2026-12-14 移除独立 3D 星盘页 + 重定义异常规则

### 移除 /orbit 独立页

- 删除 `web/orbit.html`（独立全屏星盘页）；星盘视图仍内嵌在监工台 `#orbitMount` 里。
- 旧地址兼容：`/orbit`、`/embed/orbit` 返回 **302 → /**（书签不会 404）。
- 同步清理入口：顶栏/小窗/命令面板里的「全屏 三体轨道」链接、`server.py` 路由与控制台提示、`verify_setup.py` 与 `verify_windows_e2e.py` 的路由断言、`demo.py` 的示例文案、桌面 `三体 3D 星盘.url`。
- 注意：`scripts/verify_browser.py`（Playwright 验收脚本，本机未安装依赖）仍有 `/orbit` 用例，需要时再改。

### 异常规则（`tribody/practical.py` `derive_anomalies`）

只有下面 7 类算异常，其余一律正常：

| kind | 触发条件 | 默认阈值 |
|---|---|---|
| `stalled` | 任务处于 **执行中** 且存在**活跃派单**，但超过阈值无新事件 | 30 分钟 |
| `repeat_failure` | 同一失败签名重复出现 | ≥ 2 次 |
| `rework` | 连续返工轮数 | ≥ 2 轮 |
| `overtime` | **执行中**任务耗时超过预估倍数 | 2.0× |
| `missing_receipt` | 执行已结束但没有回执/验收记录 | — |
| `low_quota` | 角色剩余额度低于阈值 | < 15% |
| `context_pressure` | 模型上下文占用接近窗口上限 | ≥ 85% |

**明确不算异常**：`review`（等人工验收）、`blocked`（人为挂起）、`done`（已完成）、没有活跃派单的空闲任务、额度未知（unknown）。

改动的核心是 `idle` → `stalled`：旧逻辑把「等验收 2752 分钟」也报成异常，新逻辑要求任务确实在执行且派单仍活跃，因此等验收不会再刷告警。测试同步改为 `test_waiting_for_review_is_not_an_anomaly` 与 `test_quiet_executor_without_live_dispatch_is_not_stalled`。

## 2026-12-14 删掉无用详情卡 + 状态胶囊 + 过程面板改悬停

- **删除节点详情卡**（点星球弹出的 `orbit-card`）：里面 6 个指标 4 个永远是「未知」，还有两段「等待采集器」空文案；更糟的是「活跃会话 0」与正在运行的派单矛盾。现在点击星球直接打开该角色的任务进度浮层。
- **状态胶囊多状态**：`roleStateWord()` 按优先级给 Hub / Executor 的胶囊取词 —— 思考（有活跃会话）> 派单（有未回执派单）> 验收（待评审）> 返工 > 开发，保留进度百分比。Supervisors 保留原有「待命 / 待评审 / 已审核」词汇，不套用阶段词。
- **过程面板改为悬停显示**：`hoverTrace` 状态 ＋ pointerenter/leave（220ms 延迟），鼠标移入星球或面板时出现，移开消失；默认舞台上不再常驻任何浮层。附加 `?trace=hub|executor|advisor` 可钉住某个面板（截图/演示用）。

## 2026-12-14 任务名摘要 + 展开原文

- 新增 `tribody/titles.py::summarize_task_title`：**本地规则摘要**（不调用模型、零成本）——切掉「用户原话 / 用户说 / the user said」之后的逐字稿，取第一句，超 26 字截断加省略号。
- `server.public_task()` 输出新增 `summary` 字段；`title` 仍是完整原始需求。
- `web/task-view.js`：当前任务面板显示 `summary`，长文本用 `<details>` 折叠，点「展开原文」看全文；任务切换按钮同样用 summary。
- `web/cockpit.js`：最近任务列表、任务详情弹层标题、菜单栏弹层标题都改用 `summary || title`，完整原文放进 `title` 属性提供悬浮查看。
- 覆盖测试 `tests/test_task_title.py`（5 条：去逐字稿、短标题不变、超长截断、空输入、英文标记）。

## 2026-12-14 当前任务面板精简 + 图形化

- scope 徽章从 3 行散文压成一行 chips：`来源标签 · Astra → DeepSeek → Carbon+Opus · 任务号 · 状态`，状态用带色描边的胶囊。
- 删掉与徽章重复的 byline（任务号/项目/来源/执行者）。
- 标题单行截断（`-webkit-line-clamp:1`），完整原文仍在「展开原文」里；任务切换标签同款截断并 `title` 悬浮全文。
- 小标题去掉前导票号（`# 8788`），避免摘要以数字开头。
- 消耗 / 耗时 / 返工 三格回到干净的两行式布局（试过的左侧彩条方案会重叠，已回退）。

## 2026-12-14 星盘标签朝向分配（不再同向 · 上方卡片不向下展开）

- 旧逻辑：三个标签各自按隐式座位序列挑位置，`advisor` 的 `up=+1` 会让上方角色优先向下展开，且没有“彼此朝向”的概念，三个标签可能同时朝右/朝下。
- 新逻辑（`web/orbit.js` 标签座位块）：把朝向变成显式的 8 个方位（W/E/N/S/NW/NE/SW/SE），每个角色有自己的偏好顺序 —— Hub 偏左（W/NW/SW）、Executor 偏右（E/NE/SE）、Supervisors 偏上或侧上（N/NE/NW）；三个朝向一次性做 8³ 组合搜索，而不是逐个贪心。
- 代价函数：天体圆重叠 + Hub 抓取孔 + 已预留的任务浮层 dock + 钳制到边缘的偏移 + 出安全区 + 偏离角色偏好；两标签重叠 +1400，同朝向（距离 < 300px 加重）最高 +640，同侧/同上下方向再叠加；位于画面上半部（`ly < 0.42h`）的天体，向下候选 +720，因此上方卡片只走侧向或朝上。
- 防抖：记住每个标签上一帧的朝向，沿用可减 55 代价，避免公转时来回跳向。删除已无用的 `crowdSide/crowdSince` 与旧的 keep/free/pinned 分档搜索。
- **拖拽期间冻结朝向**：`planetDrag` 非空时不再重新规划，直接沿用上一帧的三个朝向，标签只随天体贴合移动；松手后恢复规划。修复了拖拽时标签在两侧疯狂闪烁的问题（实测 2 秒拖拽换向次数从 hub 4 / executor 10 / advisor 8 降到 0，三个角色分别快拖 80 步也都是 0）。
- **渲染循环防崩**：`tick()` 里的 `draw()` 包了 try/catch 并只记录一次错误。此前 `draw()` 一旦抛异常，`scheduleNext()` 不会执行，渲染循环永久停摆，画布停在清屏后的空帧状态（表现为白屏/空舞台）。
- 拖拽性能实测：空闲与拖拽的帧间隔持平（约 22–23ms，软件渲染基线），无 long task、无空帧截图、无 JS 异常；开着任务浮层 dock 和 `?trace=` 面板拖拽同样 0 换向。
- 实拍核对（1680×1050）：Supervisors 在星球右侧、Hub 在上方、Executor 在下方，三者朝向不同且都不压星球；连续 20 次采样（约 50 秒公转）三个朝向 20/20 全不同，标签最小间距 35px 不重叠；1280/1024/768 宽度同样三向分离。
- 调试钩子：地址加 `?labels=1` 时把当前座位计划（含 8 个候选坐标与代价）写入 `window.__tribodySeats`，便于布局核对与截图。
- 验证：`node --check web/orbit.js` pass；`python -m unittest discover -s tests` 149 OK；`python scripts/verify_setup.py` ok；`python scripts/privacy_audit.py` 94 files / 0 leaks。

## 2026-12-14 底部额度卡：向上展开 + 鼠标悬停展示

- 三张额度卡固定在页面底部（`#quotaGrid` `bottom: 14px`），但展开体原来是 `top: calc(100% + 8px)`，点开就朝下弹出、直接跑出视口（只能看到一条边）。
- 改成 `top: auto; bottom: calc(100% + 8px)`，展开体从卡片上沿向上弹；阴影同步改为朝上，并加 120ms 的淡入。
- 交互从「点击切换」改为**鼠标悬停展示**：`pointerover` 进入卡片即展开，`pointerout` 离开后延迟 180ms 收起；展开面板是卡片的子节点，180ms 足够指针跨过 8px 间隙进入面板，进入后悬停保持、可正常点「校准额度」等控件。键盘 `focusin/focusout` 同样可展开；触屏设备（`hover: none`）仍保留点按切换。
- 实测（1680×1050）：悬停 Hub / Executor / Supervisors 三张卡，面板 top=571、bottom=868，卡片 top=875，均完整在视口内；指针跨间隙进入面板不消失，面板内点击不收起，移出 180ms 后收起。

## 2026-12-14 额度自动读取（执行器 key pool）+ 卡片不再常显“无数据”

- 之前三张卡常显“无数据”是三条链路叠加：①`quota_sync` 只支持 DeepSeek 官方余额且未配置 provider；②有活跃任务时 `task_scope` 把 executor 的 `quota_applicable` 标成 false（`tribody/task_scope.py` 与 `web/orbit.js` 各有一份），实测额度被清零；③前端 `decorateSnapshot` 只认可选的 `model-metrics.json` 采集器（本机无此接口），把 orbit 里已有的实测值覆盖成 null。
- 新增 `openai_billing` provider（`tribody/quota_sync.py`）：读 OpenAI 兼容的 `/dashboard/billing/subscription`（hard_limit_usd）与 `/dashboard/billing/usage`（total_usage，单位美分），按“本月已用 / 上限”算剩余百分比。密钥只从环境变量或 `data/dsh-env.cmd` 解析（`api_key_env`），不写进 `config.json`。
- `data/config.json` 为 executor 配置：`https://keypool.xthktech.cn/v1` + `XTHK_API_KEY`，同步间隔 1h。实测返回 `remaining_pct=94.2`（本月已用 $58,295 / 上限 $1,000,000）。
- `sync_once` 修正：角色已配置 provider 但还没有读数时首轮立即拉取，不再被 seed 的 `synced_at` 拖到 6 小时后。
- 任务态规则修正：`task_scope.py` 中 executor 改为 `quota_applicable: true`（直派 DSH 每次走的都是同一个 key pool，额度本就属于执行器），hub 也改为 `quota_applicable: true`（额度按角色独立，不因派单来源换模型而清空）；`web/orbit.js` 移除硬编码的 executor / codex-hub 清零逻辑，统一按 `quota_applicable` 判断。Codex 直派时 Hub 卡片显示 Astra 的窗口，日常态显示 Neon。
- 前端 `decorateSnapshot` 增加回退：`model-metrics.json` 采集器没有读数时，使用 orbit 快照里已测到的 `remaining_pct`；窗口类型新增 `balance`（显示“账户余额/Balance”）。Hub / Supervisors 只在采集器与校准都没有数据时才提示“Antigravity 未提供额度接口；可手动校准”。
- **接入 Antigravity CLI（agy）**：用官方 Windows 安装脚本（`https://antigravity.google/cli/install.ps1`，SHA512 校验）安装到 `%LOCALAPPDATA%\agy\bin\agy.exe`；`agy usage --json` 已登录，返回 Gemini 与 Claude/GPT 两组 5h / 周窗口。
- **启用 model-metrics 采集器**：创建 `data/dsh-headless.local.yml`（内容 `[]`，本地忽略）满足采集器的本地闸门，并在 `scripts/model_metrics.cjs` 增加 `%LOCALAPPDATA%\agy\bin\agy.exe` 兜底路径（不再依赖新 shell 的 PATH，仍可用 `AGY_BIN` 覆盖）。服务启动日志出现 `Model metrics: live collector started for this session`，约每 5 分钟刷新一次 `agy usage`。
- 结果：三张卡都有真实额度 —— Hub `5h 43% / 周 20%`（Codex 直派态显示 Astra 窗口；日常态为 Neon `5h 61.6% / 周 90.3%`）、Executor `余额 94.2%`、Supervisors `5h 61.6% / 周 90.3%`（Carbon/Gemini 共享窗口；选 Opus 时为 `5h 100% / 周 95.7%`）。

- **监工组合跟随 Hub 模型**：Hub 选 Neon 时监工为 Astra + Opus，选 Astra 时为 Carbon + Opus（Opus 始终是 Claude 侧）。`web/model-usage.js` 的 advisor 候选改为按 Hub 当前选择动态生成，不再只按派单来源写死；顶部链路徽章和星盘标签同步显示（例如 `Neon → DeepSeek → Astra + Opus`）。
- 验证：`node --check` 三个前端文件 + `scripts/model_metrics.cjs` 通过；`python -m unittest discover -s tests` 153 OK；`verify_setup.py` ok；`privacy_audit.py` 95 files / 0 leaks；`python -m tribody quota --sync` 输出 executor measured；`GET /model-metrics.json` 200 且包含 neon/carbon/opus/astra 的 5h + 周窗口。

## 2026-12-14 执行过程可读性：任务名 + 工具事件

- **Executor 卡片**多一行任务摘要（`▸ 新单 V1.8 首轮…`）：优先取 `run_trace.task_id` 对应的任务，其次取正在执行的 executor 任务；不再只有 `DeepSeek · 并发数`。
- **执行过程面板**：标题显示任务号（如 `T-2498F2 · 运行中`），下方加一行任务摘要；过滤掉 `session`、`开始一步`、`开始一轮` 这类无信息事件，只保留 thinking / 文本 / 工具调用与结果 / 完成一步。
- **事件归一化补全**（`tribody/executor.py::parse_event_stream`）：DSH 的 `tool_call` 保留工具名和 `path=/command=/pattern=` 等输入提示 → `调用 read_file · path=web/orbit.js`；`tool_result` 按 `callId` 回填工具名 → `read_file 完成` / `read_file 失败`；`thinking` 保留截断后的推理文本；工具结果摘要放在 `detail` 作为悬浮提示。
- **任务名取错根因**：Antigravity 简报首行是模板表头 `任务 / 轮次 / 执行者 / 工作目录：`，而 `dispatch_to_executor` 直接拿 `prompt` 第一行当任务名，导致任务标题、派单摘要、Hub 面板全是这行表头。新增 `tribody/titles.py::title_from_brief`：跳过模板行，优先取 `任务编号：` / `任务：` / `任务目标：` 等字段，其次取第一个普通行；任务创建、会话标签、派单摘要统一改用它。`summarize_task_title` 遇到纯模板行返回空，`public_task` 回退为 `项目 · 任务号`。
- 前端 `orbit.js` 新增 `briefTitle()`：遗留任务的模板式标题在 Executor 卡片、Hub / 监工面板中回退为任务名（或 `project · taskId`），不再显示表头。Hub / 监工面板在最近 30 分钟没有事件时回退显示最近 3 条历史记录（标题带原始时间），不再移入即空白。
- **中枢动作面板按任务汇总**：同一任务的多次派单/回执合并为一行（`派单 N · 回执 M（完成/失败/超时）· 任务名`），最多显示最近 3 个任务；不再把同一任务的重复派单逐条罗列。回执结果从 `Executor finished: <state>` 解析。

- 回填了当前两单：`T-6868A1` → `V1.9-R2（Batch 0 + Batch 1：…）`（取自其简报的「任务编号」）；`T-2498F2` → `AI 教研审校第二批开发（…）`（取自其简报的「任务」）。
- 验证：新增 `test_tool_and_thinking_events_are_human_readable` 与 3 条 `title_from_brief` 测试；`node --check web/orbit.js` 通过；158 tests OK；`verify_setup.py` ok；`privacy_audit.py` 95 files / 0 leaks。当前正在跑的任务由旧进程解析，标签仍是 `tool_call/tool_result`；服务在任务结束、空闲后已安排自动重启，后续任务生效。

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


## 2026-12-14 超时真正终止进程树（Windows）

- 现象：`bin\dsh-headless.cmd` 是 cmd 外壳，watchdog 只 `proc.kill()` 了 cmd.exe，真正的 dsh node 子进程继续运行并保持 stdout 管道，导致 `timeout_seconds`（默认 900s）实际失效、任务长时间停在 in_progress。
- 修复：Windows 下 watchdog 改用 `taskkill /T /F /PID <pid>` 终止整棵进程树；POSIX 仍用 `proc.kill()`。
- 回归：新增 `test_timeout_stops_a_long_event_stream_run`（60s 睡眠桩 + 2s 超时，实测约 3s 内结束）；159 tests OK，privacy 95/0。


## 2026-12-15 验收自动化（方案 A）

- 本地 `data/settings.json`（不入库）打开 `automation.auto_accept=true`、`auto_rework=true`、`max_retries=2`。
- `practical.run_auto_verification`：状态为 `review` 且无 `checks`、或 `category` 无验收命令（`run_acceptance` 返回 `not_run/unverified`）的任务，自动标为 `done` 并记录 `auto_accept.status="unverified"`（`not_supervisor_review`），不再永久停在待验收；有检查清单的任务仍按原逻辑（通过→done，失败→自动返工，超限后留 `review` 等人工处理）。
- rail 的“待验收”改名“需要我处理”：只列 `review`（自动验收未过等）和 `blocked` 任务；每条给出原因（自动验收未通过、已阻塞·执行超时、监工评审结论等），不再显示“进度 88% · review”。总览页待验收表同步替换为原因列。
- 状态/阶段/提示文案同步改为“待处理 / 需要我处理 / 已完成·未验证”；`autoAcceptLabel` 说明新行为。
- 历史清理：6 个 review 任务按新规则自动关闭（无可用检查 → 已完成·未验证）；两条 2026-12-12 的“只回复 OK”阻塞测试单归档为完成。剩余 3 条 blocked（2 条执行超时、1 条监工首验未通过）留在“需要我处理”。
- 说明：自动调用监工模型（Astra/Carbon/Opus）评审未接线，无检查清单任务走“已完成·未验证”兜底；如需要真正的监工自动评审，需要另接一次模型评审。
- 验证：新增 2 条自动化测试；161 tests OK；verify_setup ok；privacy 95/0。


## 2026-12-15 中枢阶段思考（Hub trace）

- 新增 `tribody/hub_trace.py`：`/api/state` 的 `hub_trace` 为当前 Hub 提供阶段消息。
  - Neon / Antigravity：读取 `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` 的 `PLANNER_RESPONSE.thinking` 与 `update_focus`，按任务 ID/标题关键词/项目匹配会话（分数 < 2 不匹配），取最近 3 条；用户原话、工具参数只参与匹配，不返回。
  - Astra / Codex：优先用 `data/codex-progress` 已绑定的 commentary，否则扫描 `~/.codex/sessions/**/rollout-*.jsonl` 的 `AgentMessage(commentary)`；最近 3 条。
  - 仅 loopback + 默认 data + 本地 overlay（`metrics_local_only()`）返回，不落库、不写文件；LAN 只读/demo 为 None。匹配任务跟随当前 Hub 角色（scope hub_model 或 roles.hub.provider）。
- Hub 面板：顶部显示模型来源（`Neon · gemini-…` / `Astra · Codex`），阶段消息为 `思考/焦点/进展 · 文本`，保留 1 条按任务的派单/回执汇总；状态文案 `思考中/空闲`；无消息时退回原行为。
- 本机创建了 `data/codex-progress/` 以启用 Codex turn 绑定（opt-in）。
- 测试：`tests/test_hub_trace.py` 6 条；167 tests OK；verify ok；privacy 95/0；真实数据验证 Neon `T-B91ED4` 的 thinking/focus 匹配正确。


## 2026-12-15 面板自动展示 + 执行器动作可读化

- 面板自动展示：无 hover/pin 时，`hub`/`executor`/`advisor` 中 `active` 的角色面板自动钉在芯片下方（Hub 思考中、Executor 运行中），不再必须鼠标移入；hover/pin 仍优先。
- 执行器动作字段：
  - 工具名映射为中文动作（`read→读取文件`、`edit→修改文件`、`pwsh→运行命令`、`grep→搜索内容`、`write→写入文件`、`todo_write→更新计划` 等），tool_call 显示 `调用读取文件 · path=...`，tool_result 显示 `读取文件 完成/失败`。
  - 流式解析跨行保留 `callId→工具名`（`parse_event_line` 接收共享 map），修复 tool_result 只显示“工具 完成”。
  - 状态标签带序号：`开始第 N 步`、`第 N 步完成 · x tok`、`开始第 N 轮`、`本轮结束`；final 标为 `交付完成`。
  - 面板优先展示最近 12 条事件中的 thinking/工具/回复/交付，不再被 `完成一步/结束一轮` 占满；显示前缀 `思考 · / 回复 · / 交付完成 ·`，`latest_run_trace` 上限 14→30。
- 测试：更新 `test_event_stream_trace.py`（中文动作标签、跨行工具名）；167 tests OK；privacy 97/0。


## 2026-12-15 中枢模型切换同步到星盘

- Hub 卡片里把 Neon 切成 Astra 后，星盘 Hub 芯片仍显示 Neon 的根因：`orbit.js` 对非作用域（日常）角色把模型名写死为 Neon/Astra+Opus/DeepSeek，没用 `decorateSnapshot` 给出的当前选择。改为优先使用被装饰节点上的短模型名（`n.provider`，仅短名/非配置长句），否则回退默认；厂商图标继续跟随 `display_selected`。
- Hub 阶段消息改为双来源：`/api/state` 的 `hub_trace.sources = {antigravity: …, codex: …}`；前端按 `model_view.roles.hub.selected` 选择（neon→Antigravity，astra→Codex），切换模型后思考来源同步切换。
- 实测：切换 Neon→Astra 后 Hub 芯片显示 `Astra` + OpenAI 图标，额度卡/监工配对（Carbon + Opus）同步；切回 Neon 恢复。星球本体仍是 Hub 角色纹理，不按 Neon/Astra 分贴图。
- 测试：新增 `test_all_hub_traces_exposes_both_sources_for_client_switch`；169 tests OK；privacy 97/0。

- 2026-12-15：Executor 芯片去掉任务名那一行（面板里仍有任务名），芯片只保留角色/状态/模型。


## 2026-12-16 安装到桌面

- 新增 `scripts/install_desktop.ps1`：在当前用户桌面生成 `三体工作台.lnk`（可用 `-Name` 改名、`-StartMenu` 同时装开始菜单、`-Uninstall` 移除）。快捷方式用 `pythonw.exe` 运行 `scripts/launch_gui.py`，无控制台窗口；点击后如服务未运行会先启动，再打开浏览器；图标用 `assets/tribody-app.ico`。
- 本机已安装：`D:\HuaweiMoveData\Users\10027\Desktop\三体工作台.lnk`；实测 `python scripts/launch_gui.py --no-open` 能拉起服务（`/api/health` ok、非 demo）。


## 2026-12-16 顾问角色统一命名

- 界面里顾问角色统一为“顾问”（英文统一 Advisors）：星盘芯片（原“监工组/顾问组”）、额度卡标题与“顾问额度”页签、底部额度卡、流程链、动作面板（“顾问动作”）、待评审/已评审/结论/额度提示、任务详情与推荐理由等。
- 后端生成的公开事件文案同步改为“顾问评审/等待顾问验收/非顾问评审”；测试 `test_tribody.py` 的名称期望同步。
- 保留未改：产品品牌词“监工台/局域网监工”等非角色含义文案；历史任务里已经写入的“监工评审”旧事件文本。


## 2026-12-18 TriBody 执行器停用 xthk，改走 DeepSeek 官方路由

- `~/.dsh/profiles/headless/cordis.patch.yml`：移除 `llm-pi-ai` 的 xthk provider，改为与桌面 DSH 一致的 `llm-deepseek`（`deepseek-official`，baseURL `https://ark.cn-beijing.volces.com/api/plan`），`agent-default-model` = `deepseek-official / deepseek-v4.1-flash-1214`（reasoningEffort: high）。
- 凭据：headless CLI 启动时未从共享 credentials 读到 `DEEPSEEK_API_KEY`，因此本地 `data/dsh-env.cmd`（gitignored）写入 `set "DEEPSEEK_API_KEY=..."`；`bin/dsh-headless.cmd` 启动时加载。`XTHK_API_KEY` 已从该文件移除。
- 额度同步：`data/config.json.quota_sync` 改为 `enabled: false, providers: {}`；executor 额度记录重置为 `unconfigured`，不再读取 xthk keypool（执行器额度卡会显示未知，直到接入新的 DeepSeek 额度来源）。
- 验证：`bin/dsh-headless.cmd --json "只回复两个大写字母：OK"` 返回 thinking + `text: OK`、`turn_end reason: completed`；TriBody 已重启，`/api/health` 200，quotas executor 为 unconfigured。


## 2026-12-18 DSH 派单超时调整

- `data/config.json` 的 `executors.dsh.timeout_seconds`：900 → 1800（本地配置，不入库）。
- `AGENTS.md` 增加规则：DSH 评审/多步任务不要传 600 这类短 `--timeout`，省略则用配置的 1800 秒，或显式至少 1800；超时会记为 blocked 且丢失未完成的部分工作。
- 原因：T-9C720C 由 Codex 以 `--timeout 600` 派单，运行到第 50 步（346k tok）仍在正常读文件时被 watchdog 杀掉。
