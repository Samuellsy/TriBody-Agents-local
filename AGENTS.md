# TriBody Agent Guide

TriBody is a three-body multi-agent orchestration cockpit and 3D orbital telemetry visualizer.

## Dispatching work in an existing dual-hub workspace

When the user assigns work to DSH, use the project's dispatch entry for the conversation that received the request. Keep the same task ID for follow-up work on that assignment.

- From Antigravity with Neon, use `bin\neon-dispatch.cmd` with `--prompt-file` and the brief's absolute path. This records Neon as Hub and assigns Astra and Opus as supervisors.
- From Codex with Astra, use `python -m tribody dispatch --exec dsh --initiator codex --run --wait` with `--prompt-file` and the brief's absolute path. This records Astra as Hub and assigns Carbon and Opus as supervisors.
- DSH dispatch timeout: do not pass a short `--timeout` such as 600 for review or multi-step tasks. Omit it to use `executors.dsh.timeout_seconds` from `data/config.json` (1800 seconds on this machine), or pass at least 1800. A run cut off by the timeout is recorded as `blocked` with no final receipt, and its partial work is lost.
- Report milestones through `tribody task update` with the task ID and `--report`. Keep each update to one public outcome or next check. Record a supervisor review only when that review actually happened.

## Core Onboarding Rule: 4-Step Protocol

When a user sends a short one-liner (e.g. *"帮我按照 TriBody-Agents 配置三体多 Agent 系统"* or *"Set up TriBody Agents from https://github.com/AFangTeam/TriBody-Agents"*), **never ask them for a longer prompt and never write personal rules or overwrite `data/config.json` before interviewing them**. Follow [docs/AGENT_START.md](docs/AGENT_START.md) and [docs/WORKFLOW_INTERVIEW.md](docs/WORKFLOW_INTERVIEW.md) automatically:

1. **Interview First**: Ask about the user's own workflow, available models/tools, quota limits, approval boundaries, and high-stakes projects in one concise turn.
2. **Propose a Capability-Based Split (High-Bar Advisor/Opus Guardrail)**: Present a concise role-allocation table (`Hub` / `Executor` / `Advisor`) showing what each model owns, what it must NOT do, and strict **high-bar gates** for the scarce Advisor (e.g., Claude Opus)—only `visual_or_tone`, `major_plan_fork`, and `rework_arbitration` via `<=3KB` text briefs, never routine coding or raw repo reading. Wait for user confirmation.
3. **Configure, Launch & Verify**: Generate `data/config.json` and tailored rules, launch the Cockpit + 3D Orbit Web App, and run `python3 scripts/verify_setup.py`.
4. **Concise Handoff Cheat Sheet (Mandatory Closing)**: End with a crisp 4-line summary telling the user: (a) what multi-agent tasks they can hand off now, (b) how to explicitly request Opus anytime when a task needs it (`--priority critical` or saying so in plain text), and (c) the verified local URLs.

## Repository Boundaries

- Runtime state lives in `data/` (or `$TRIBODY_HOME`) and is gitignored. Never commit personal logs, credentials, or local workspace paths.
- Keep synthetic demo data (`--demo`) clearly separated from live telemetry. Never present demo numbers as live measurements.
- Run `python3 -m unittest discover -s tests`, `python3 scripts/verify_setup.py`, and `python3 scripts/privacy_audit.py` before pushing changes.
