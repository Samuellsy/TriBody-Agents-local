---
name: tribody-setup
description: Interview-first onboarding and three-body multi-agent orchestration skill for TriBody. Always interviews the user's workflow first, proposes a capability-based model split with high-bar Opus/Advisor guardrails, configures after confirmation, and finishes with a concise multi-agent & Opus usage cheat sheet.
---

# TriBody Setup & Orchestration Skill

Use this skill when a user wants to configure a multi-agent workflow with TriBody or connect their agents to the TriBody Cockpit and 3D Orbital Visualizer.

## Mandatory 3-Phase Protocol (Keep Replies Concise)

### Phase 1: Ask About the User's Workflow First (Before Any Config Edits)

Never copy someone else's personal rules or guess the user's stack. Ask the 5 concise questions in `docs/WORKFLOW_INTERVIEW.md` in **one turn**:

1. **Models & Tightest Quota**: Which 2–3 models, CLIs, or IDEs do they use, and which runs out of quota fastest?
2. **80% Daily Workload**: Multi-file coding/debugging, data/scripts, writing/content, UI/visual design, automation, or mixed?
3. **Biggest Friction**: Draining flagship quota on chores, context bloat, rework loops, or tracking parallel runs?
4. **Hard Approval Red Lines**: Which actions must always stop for human approval (`git push`, deletes, publishing, billing)?
5. **High-Stakes Projects & Cockpit Mode**: Which critical projects must always allow Advisor review, Demo vs. Live preference, `/orbit` secondary screen, and default language (`zh`/`en`)?

### Phase 2: Propose a Model-Capability Split & High-Bar Advisor Guardrails

Map the user's answers using `docs/WORKFLOW_INTERVIEW.md` and `docs/ARCHITECTURE.md`, and present a **short division-of-labor table** (`Role | Model | Owns | Explicitly Forbidden | Quota Guardrail`):

1. **Hub** (fast coordinator): Plain-language intake, Track 0 small edits, single-axis briefs, receipt verification.
2. **Executor** (workhorse coding CLI): Multi-file edits, write-run-fix loops, data/scripts, automated tests.
3. **Advisor — High Bar Only** (scarce flagship like **Claude Opus**): Strictly reserve for `visual_or_tone`, `major_plan_fork`, and `rework_arbitration` using `<=3KB` plain-text briefs (`templates/ADVISOR_GATE_BRIEF.md`). **Explicitly forbid** routine coding, normal debugging, or browsing raw source trees on the Advisor so quota is never drained quickly.
4. **3-Track & Dynamic Thresholds**: Track 0 (direct small tasks), Track 1 (local zero-LLM compression), Track 2 (Executor handoff), plus Hub `<30%` / Executor `<20%` / Advisor `<30%` fallbacks.

Wait for the user's confirmation before editing files.

### Phase 3: Apply, Launch, Verify & Deliver Concise Cheat Sheet

Only after confirmation:

1. Run `python3 -m tribody init` and write the agreed role labels, thresholds, and `routing.must_consult_projects` to `data/config.json`.
2. Render a tailored rule snippet from `templates/AGENTS_SNIPPET.template.md` for the user's workspace.
3. Start the Cockpit (`bash scripts/start.sh` / `bash scripts/start.sh --demo`, or Windows `scripts\start.cmd` / `scripts\start-demo.cmd`) and run `python3 scripts/verify_setup.py`.
4. **End with a concise 4-line reminder card**:
   - **Multi-agent tasks ready to hand off** (multi-file features, debug-test loops, data/scripts, batch automation).
   - **How to invoke Opus anytime**: Tell the agent *"Consult Opus on this task"* (or `--priority critical`) whenever an important task didn't trigger Opus automatically.
   - **Verified URLs** (`/`, `/orbit`, `/widget`) & `data/config.json` path.
   - **One concrete starter command** to test a live dispatch arc.
