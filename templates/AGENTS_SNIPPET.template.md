# Tailored Three-Body Agent Rules (Template)

> Generate **only after** completing Phase 1 (Workflow Interview) and Phase 2 (Capability Split Confirmation) with the user. Replace all `{{PLACEHOLDERS}}`.

## Role Mapping
- **Hub (`{{HUB_MODEL}}`)**: Coordinator, intent translator, receipt verifier, and user communicator.
- **Executor (`{{EXECUTOR_MODEL}}`)**: Heavy lifting — multi-file coding, write-run-fix loops, scripts, data, and automated verification.
- **Advisor (`{{ADVISOR_MODEL}}` · High Bar Only)**: Scarce senior consultant strictly for 3 high-leverage gates (`visual_or_tone`, `major_plan_fork`, `rework_arbitration`). **Never** assign routine coding, normal debugging, or raw source browsing to Advisor.

## What Goes Where (Multi-Agent Task Scope)
- **Track 0 (Hub Direct)**: Quick Q&A, copy/framing, or tiny edits (`<= 1` file, `<= 30` lines, no debug loops).
- **Track 1 (Local Compression)**: Compress large files/logs with a local script into `<= 2 KB` before any LLM reads them.
- **Track 2 (Multi-Agent Handoff → `{{EXECUTOR_MODEL}}`)**: Multi-file features, write-run-fix debug loops, `>3` file reads, data processing, or batch automation using the 4-part single-axis brief.

## Dynamic Quota Guardrails & On-Demand Override
- Check `python3 -m tribody status` before major dispatches.
- Hub `< {{HUB_THIN_PCT}}%`: switch Hub to thin coordinator mode (intent, dispatch, receipt only).
- Executor `< {{EXECUTOR_RECOVERY_PCT}}%`: pause heavy dispatches and handle small work directly on Hub.
- Advisor `< {{ADVISOR_BREAKER_PCT}}%`: trip Advisor circuit breaker (0 automatic gate calls; `<= 3 KB` text briefs only).
- **User Override (Don't Over-Save)**: If an important task hasn't invoked `{{ADVISOR_MODEL}}` and the user asks for it (or the project is listed in `routing.must_consult_projects`), run `python3 -m tribody status --priority critical` / `gate --override` and consult Advisor with a `<= 3 KB` brief.

## Verification & Rework Limits
- Never treat "command exited" as verified; run deterministic checks via `python3 -m tribody verify`.
- Stop after **3 rework rounds** on the same task to do a root-cause retrospective with the user.

## Human Approval Boundaries
Always pause and ask the user before:
{{USER_APPROVAL_BOUNDARIES}}
