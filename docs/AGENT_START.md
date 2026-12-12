# Agent Onboarding Guide (`AGENT_START.md`)

Executable setup protocol when a user hands this repository to an AI coding agent. Keep every reply **concise and plain-spoken**.

---

## Phase 1 — Ask About the User's Workflow First (Do Not Skip)

Before editing `data/config.json` or writing any rules, ask the 5 concise questions in [WORKFLOW_INTERVIEW.md](WORKFLOW_INTERVIEW.md) in **one single turn** (what models/subscriptions they use, their 80% daily workload, quota/context pain points, hard approval boundaries, and high-stakes projects).

Wait for their answers before proposing or writing configs.

---

## Phase 2 — Propose a Model-Capability Split (High-Bar Opus/Advisor Guardrail)

Using [WORKFLOW_INTERVIEW.md](WORKFLOW_INTERVIEW.md) and [ARCHITECTURE.md](ARCHITECTURE.md), reply with a **short decision table** and ask the user to confirm:

| Role | Assigned Model | Owns | Explicitly Forbidden | Quota Guardrail |
|---|---|---|---|---|
| **Hub** | Fast coordinator | Plain-language intake, Track 0 small edits, single-axis briefs, receipt verification | Sprawling multi-file grinds or raw log hoarding | Thin-hub `<30%` |
| **Executor** | Strong coding/CLI model | Multi-file coding, write-run-fix loops, data/scripts, automated tests | Guessing ambiguous goals without a clear brief | Recovery `<20%` |
| **Advisor** *(high bar)* | Scarce flagship (e.g., Claude Opus) | **Only 3 gates**: `visual_or_tone`, `major_plan_fork`, `rework_arbitration` | **Never** routine code, normal debugging, or browsing raw directories (prevents rapid quota drain) | `<=3KB` text brief; 3/5h cap; `<30%` breaker |

Wait for the user to confirm or tweak the proposal.

---

## Phase 3 — Apply, Launch, Verify & Deliver Concise Cheat Sheet

Only after confirmation:

1. **Initialize clean workspace**:
   ```bash
   python3 -m tribody init
   ```
2. **Apply agreed role labels, thresholds, and `routing.must_consult_projects`** to `data/config.json`, setting `workflow_profile.interview_completed` to `true`.
3. **Generate tailored rules** from `templates/AGENTS_SNIPPET.template.md` (show where to place them; never overwrite existing global rules without permission).
4. **Verify**:
   ```bash
   python3 scripts/verify_setup.py
   ```
5. **Launch the Cockpit**:
   - Demo preview: `bash scripts/start.sh --demo` (Windows: double-click `scripts\start-demo.cmd` or `powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1 -Demo -Open`)
   - Live workspace: `bash scripts/start.sh` (Windows: double-click `scripts\start.cmd` or `powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1 -Open`)
6. **Close with a crisp 4-item user reminder card** (keep it short!):
   - **Multi-agent tasks ready to hand off**: e.g., multi-file features, debug-test loops, data processing/scripts, batch automation.
   - **How to call Opus anytime**: *"If a task hasn't invoked Opus/Advisor automatically, just tell me 'Please consult Opus on this' (or use `--priority critical`) so we never over-save on work you care about."*
   - **URLs**: Cockpit `http://127.0.0.1:8765/`, 3D Orbit `/orbit`, Widget `/widget`.
   - **Verification**: `verify_setup.py` result + config path (`data/config.json`) + 1 starter command.
