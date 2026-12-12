<p align="center">
  <img src="assets/tribody-icon.png" alt="TriBody Agents icon" width="112" height="112">
</p>

<h1 align="center">TriBody Agents</h1>

<p align="center">
  <a href="README.md">简体中文</a> · English
</p>

<p align="center">
  <strong>The two rankings are inverted: your sharpest models (Opus &gt; Gemini &gt; Codex) burn quota fastest, while your workhorse models (Codex &gt; Gemini &gt; Opus) are the opposite.</strong><br>
  <strong>TriBody Agents</strong> pairs <strong>Hub coordination (Gemini / Antigravity) + heavy Executor delivery (Codex) + high-bar Advisor gates (Claude Opus)</strong> inside a zero-permission Web App (PWA) &amp; 3D Orbital HUD for Mac, Windows, and iPad.
</p>

> **Language note:** This repository defaults to Simplified Chinese (`README.md` and the initial Web App view). Click **EN** in the top bar (or open `/?lang=en`) to switch the entire Cockpit and 3D Orbit to English at any time.

---

## Watch TriBody Agents in Action

[![Claude老被封？我搭了个三体AI系统 (Chinese audio)](assets/video/cover.jpg)](https://www.youtube.com/watch?v=JwBqrKzmcXE)

[Watch on YouTube](https://www.youtube.com/watch?v=JwBqrKzmcXE) · [Watch on Bilibili · 阿方EricFang](https://www.bilibili.com/video/BV1DCCqzSEJA/) · [Watch on Xiaohongshu](https://www.xiaohongshu.com/explore/6b195b4300000000130055fd)

By AFang EricFang. Video language: Chinese.

---

## How TriBody Splits Work (High-Bar Opus Guardrails)

| Role | Typical Model | What It Owns | Explicitly Off-Limits | Quota Guardrail |
|---|---|---|---|---|
| **Hub** | Gemini / Antigravity | Understands plain language, interviews workflow, dispatches crisp briefs, verifies receipts | Avoids sprawling multi-file grinds and raw log/image hoarding | Shifts to thin-hub below `30%` |
| **Executor** | Codex | Multi-file coding, write-run-fix loops, data scripts, builds & automated tests | Needs clear single-axis briefs—no guessing | Pauses heavy work below `20%` |
| **Advisor** | Claude Opus | **High-bar 3 gates only**: (1) visual/tone direction, (2) high-rework architectural forks, (3) tie-breaker after 2 failed reworks | **Never** routine coding, browsing huge source trees, or normal debugging—prevents draining Opus quota | `<=3KB` plain-text briefs only; 3 gates / 5h; trips breaker below `30%` |

### 3-Line Daily Cheat Sheet
1. **Quick daily questions**: Ask the model that fits best directly (copy/framing to Hub, small code lookup to Executor).
2. **Complex multi-step work** (cross-file features, debug loops, data/build pipelines): route through **TriBody** (`brief → dispatch → execute → verify`).
3. **Call Opus on demand**: If a run hasn't invoked Opus on work you care deeply about, simply say **"This task is critical—consult Opus during the run"** (or use `--priority critical`).

---

## One-Line Setup Prompts

No manual config needed—just copy one sentence to your Agent; every guardrail and setup step lives inside the repo for the Agent to read automatically:

- **For Antigravity**:
  ```text
  Set up TriBody Agents on this machine from https://github.com/AFangTeam/TriBody-Agents.
  ```
- **For Codex** (with how TriBody works):
  ```text
  Set up TriBody Agents from https://github.com/AFangTeam/TriBody-Agents (Hub splits & verifies, Codex does heavy lifting, Opus guards high-bar gates).
  ```

<details>
<summary>Auto-Execution Protocol for AI Agents (Skip if human; Agents follow strictly)</summary>

When a user sends either one-liner above, never ask them to paste a longer prompt—execute these 4 steps automatically:
1. **Read repo rules first**: Read `AGENTS.md`, `docs/AGENT_START.md`, and `docs/WORKFLOW_INTERVIEW.md` before modifying any user config.
2. **Interview workflow first**: In one concise turn, ask the 5 questions in `docs/WORKFLOW_INTERVIEW.md` (available models/quotas, 80% daily work, biggest pain points, hard approval red lines, and critical projects).
3. **Propose capability split + high-bar Opus guardrail**: Present a compact role table (`Role | Model | Owns | Explicitly Forbidden | Quota Guardrail`) for confirmation. Keep **Claude Opus / Advisor** strictly behind a high bar (`visual_or_tone`, `major_plan_fork`, `rework_arbitration`, `<=3KB` plain-text briefs, rolling 5h cap, `<30%` breaker)—**never** assign routine coding, normal debugging, or raw source browsing to Opus.
4. **Apply, verify & close with a 4-line cheat sheet**: Run `python3 -m tribody init`, write the confirmed `data/config.json` and rule snippet, launch the Cockpit, run `python3 scripts/verify_setup.py`, and concisely remind the user: (1) which multi-agent tasks to hand off now, (2) how to proactively request Opus anytime (*"Consult Opus on this task"* or `--priority critical`), (3) local URLs (`/`, `/orbit`, `/widget`), and (4) one starter command.

</details>

Guides: [Onboarding Protocol](docs/AGENT_START.md) · [Workflow Interview](docs/WORKFLOW_INTERVIEW.md) · [Five Principles](docs/ARCHITECTURE.md) · [tribody-setup Skill](.agents/skills/tribody-setup/SKILL.md)

---

## Live Preview

### Full-Page Three-Body Cockpit (SVG Quota Rings + 3D Orbit + Active Tasks)
![TriBody Agents full-page dark view showing three SVG circular quota rings and the interactive 3D collaboration orbit](assets/screenshots/cockpit-dark.png)

### Zero-Permission Web-App Menu-Bar Dropdown (`M`)
No macOS Accessibility permissions, no Screen Recording prompts, and no native installer required. Click the compact 3-ring status pill in the top bar (or press `M`) to drop down a menu-bar-style HUD—or pop it out at `/widget`.

![TriBody Web-App Menu-Bar Dropdown Popover showing three mini quota rings, pending decision choices, and running task charge bars](assets/screenshots/menubar-dropdown.png)

### Fullscreen 3D Orbital HUD for Secondary Monitors & iPad (`/orbit`)
![TriBody Fullscreen 3D Orbital HUD with live side quota rings](assets/screenshots/orbit-fullscreen.png)

---

## Why TriBody Agents?

Running multiple AI models side by side usually creates two headaches: burning scarce top-tier model quota on routine chores, and losing track of which agent is actually working on what.

**TriBody Agents** organizes your AI stack into three clear roles—**Hub**, **Executor**, and **Advisor**—inside one lightweight, zero-dependency **Web App (PWA)**:

- **Full-Page Three-Body Cockpit (`/`)**: SVG circular quota rings with live burn rate, ETA & reset countdown, dynamic 3-track routing banner, pending human decisions, active task charge bars with timeline drawer, dispatch & receipt feed, scarce-advisor 5h gate ledger, token usage charts, and `Ctrl+K / ⌘K` command palette.
- **Interactive 3D Orbital Visualizer (`/orbit`)**: three optical-volume planets orbiting smoothly, pulsing activity rings, luminous Bezier light-stream handoffs (`Dispatch` / `Receipt` / `Consult`), and **3D orbiting Session Satellites** around each planet.
- **Zero-Permission Menu-Bar Dropdown (`M`) & Pop-Out Widget (`/widget`)**: get the exact compact menu-bar overview inside your browser or installed Web App without granting any macOS or Windows system permissions.
- **Supervision-First iPad / LAN Mode (`--lan --read-only-lan`)**: open the Cockpit or `/orbit` on an iPad on the same Wi-Fi to supervise progress—deliberately **without** per-agent direct-chat steering clutter.
- **Installable PWA**: use macOS Safari *Add to Dock*, Chrome/Edge *Install App*, or iPad Safari *Add to Home Screen* to run TriBody in its own standalone window.
- **Configurable Real Executor Runner (`dispatch --exec`)**: Ships a configurable command template (default `codex exec`; dry-run by default, add `--run --wait --verify-cmd` to execute without `shell=True` or credential forwarding), driving `queued → running → done_unverified → verified`, automatic SHA-256 verification, and live orbit handoff arcs.
- **Opt-In Metadata-Only Session Collector (`collect --once / --watch`)**: Off by default; when explicitly enabled, reads only file counts and `mtime` from `~/.codex/sessions` (**never reads transcripts, never exposes local paths, never fabricates quotas**) so live planets naturally orbit real active satellites.
- **Critical-Project Advisor Override**: For high-stakes projects you care deeply about, use `--priority critical`, `routing.must_consult_projects`, and `gate --override` so budget-saving rules never over-optimize away Advisor review (logged transparently with `override=true`).

---

## Manual Quickstart & Details

Use the **one-line setup prompts** above to have your agent interview your workflow and configure TriBody for you—or launch manually below.

---

## Manual Quickstart (Zero External Dependencies)

Requires **Python 3.10+** only (pure Python standard library + zero-build browser Canvas/SVG). Works on macOS, Linux, Windows, and iPad browsers.

### macOS / Linux

```bash
git clone https://github.com/AFangTeam/TriBody-Agents.git
cd TriBody-Agents
bash scripts/setup.sh

# Preview immediately with live-animated 3D Demo telemetry
bash scripts/start.sh --demo

# Start live workspace with read-only iPad / LAN supervision
bash scripts/start.sh --lan --read-only-lan
```

### Windows (One-Click `.cmd` or PowerShell)

After cloning or extracting the ZIP, you can **double-click** `scripts\setup.cmd` to initialize and `scripts\start-demo.cmd` to launch Demo Mode in your browser (`scripts\start.cmd` starts Live Mode and auto-opens the browser), or run from PowerShell:

```powershell
git clone https://github.com/AFangTeam/TriBody-Agents.git
cd TriBody-Agents
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start.ps1 -Demo -Open

# Read-only LAN / iPad supervision (allow Python on Private networks only in Windows Defender Firewall)
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start.ps1 -Lan -ReadOnlyLan -Open
```

> **Windows Notes**: `setup.ps1` and `start.ps1` automatically skip Microsoft Store `WindowsApps` stub shims. In **Edge / Chrome**, click **Install App** in the address bar for a standalone window (non-Apple platforms automatically show `Ctrl+K` for the command palette).

### Or Download the Latest Release ZIP

You can also grab `TriBody-Agents.zip` directly from [Latest Release](https://github.com/AFangTeam/TriBody-Agents/releases/latest) without git (on Windows, extract and double-click `scripts\setup.cmd` then `scripts\start-demo.cmd`):

```bash
curl -fL -o TriBody-Agents.zip https://github.com/AFangTeam/TriBody-Agents/releases/latest/download/TriBody-Agents.zip
unzip TriBody-Agents.zip
cd TriBody-Agents
bash scripts/setup.sh
bash scripts/start.sh --demo
```

Open in your browser (append `?lang=en` for English immediately):
- **Full AI Cockpit Web App:** <http://127.0.0.1:8765/?lang=en>
- **Fullscreen 3D Orbit HUD (secondary monitor / iPad):** <http://127.0.0.1:8765/orbit?lang=en>
- **Pop-Out Mini HUD:** <http://127.0.0.1:8765/widget?lang=en>

---

## First Verifiable Starter Task

With the server running in Live Mode (`bash scripts/start.sh`), run these four commands from another terminal (or drop a `.json` event file into `data/inbox/`):

```bash
# 1. Push sample quota telemetry
python3 -m tribody quota hub --remaining 82 --burn 4.5 --window "7d window"
python3 -m tribody quota executor --remaining 66 --burn 8.0 --window "5h window"
python3 -m tribody quota advisor --remaining 58 --burn 1.5 --window "5h window"

# 2. Check dynamic routing recommendation
python3 -m tribody status --lang en

# 3. Spin up a 3D Session Satellite around Executor
python3 -m tribody session S-01 --role executor --label "Run test suite" --status running

# 4. Light up a live Dispatch light stream (or add --exec codex --run --wait --verify-cmd to run a real Executor + SHA-256 verification)
python3 -m tribody dispatch --from hub --to executor --kind dispatch "Implement CSV export + tests"

# 5. (Optional) Explicitly run the opt-in metadata-only local session collector
python3 -m tribody collect --once --enable

# 6. (Optional) Force Advisor consultation on a critical project (don't over-save!)
python3 -m tribody status --priority critical --lang en --json
```

See [docs/TELEMETRY_API.md](docs/TELEMETRY_API.md) for the complete REST API, zero-permission `data/inbox/` drop-in collector, SessionStart hook integration (`--hook`), and deterministic SHA-256 verification CLI.

---

## Capability & Verification Boundary

| Area | Status | Notes |
|---|---|---|
| Local Python 3.10+ server, CLI, routing, gate ledger & inbox collector | Built & tested | Verified via `unittest`, `scripts/verify_setup.py`, and `scripts/verify_release_install.py` (Desktop VM workflow template in [docs/desktop-vm.yml](docs/desktop-vm.yml)). |
| Full-page Cockpit, 3D Orbit + Session Satellites, Menu-Bar Dropdown & PWA | Built & browser-verified | Verified in headless Chrome (desktop + narrow viewport, 8 checks, zero console/page errors). |
| iPad / LAN read-only supervision (`--lan --read-only-lan`) | Built & tested | Localhost writes allowed, non-loopback writes blocked (`HTTP 403`) when `--read-only-lan` is enabled. |
| Privacy & personal-rule isolation | Audited | Automated check via `scripts/privacy_audit.py`; runtime `data/` is gitignored. |
| Windows Cloud VM Deep E2E (Server 2022 / 2025) | Verified on 4-OS CI | [.github/workflows/desktop.yml](.github/workflows/desktop.yml) passes on `windows-2022` (Python 3.11) and `windows-2025` (Python 3.13): `setup.ps1`/`setup.cmd`, 28 unit tests (0 skipped), all 4 deep E2E suites in [verify_windows_e2e.py](scripts/verify_windows_e2e.py) (real `start.cmd` service lifecycle & unlocked cleanup, Chinese-path CLI without `PYTHONUTF8`, `.cmd`/`.ps1` + async executors, 4-thread NTFS inbox stress), clean ZIP install, and Playwright **Chromium + Microsoft Edge** 12-check PWA/rendering suite (alongside `macos-latest` and `ubuntu-latest`). |
| Physical Windows 10/11 & live `codex` CLI integration | Pending physical device verification | All automated flows and headless Edge are verified on Windows Server VMs; real-world `codex` CLI execution and interactive Windows Defender LAN prompts remain to be confirmed on a physical Windows PC. |
| Per-agent direct-chat steering & native OS menu-bar binaries | Intentionally excluded | Kept strictly supervision-first and zero-permission across macOS, Windows, Linux, and iPadOS. |

---

## Contributing & License

Contributions are welcome—see [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

[MIT License](LICENSE) © 2026 AFangTeam.
