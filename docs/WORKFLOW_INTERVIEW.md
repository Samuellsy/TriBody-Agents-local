# Workflow Discovery Interview (`WORKFLOW_INTERVIEW.md`)

Ask these **5 concise questions** in one turn **before** configuring TriBody. Adapt the Three-Body split to the user's actual tools instead of forcing someone else's habits onto them.

## The 5 Questions (One Turn)

1. **Your Models & Tightest Quota**: Which 2–3 models, CLIs, or IDEs do you subscribe to (e.g., Gemini/Antigravity, Codex, Claude Code/Opus, Cursor, local models), and which one runs out of quota fastest?
2. **Your 80% Daily Work**: What tasks take most of your week? (e.g., multi-file coding & debugging, data/scripts, writing/content, UI/visual design, automation, mixed)
3. **Biggest Friction Today**: What breaks most often—burning flagship quota on routine chores, long sessions losing focus, rework loops, or losing track of parallel sessions?
4. **Hard Approval Red Lines**: Which actions must *always* stop and ask you first? (e.g., `git push`, deleting files, publishing, spending money, external messages)
5. **High-Stakes Projects & Cockpit Mode**:
   - Which important projects should **always** allow calling your Advisor (`routing.must_consult_projects` / `--priority critical`) so budget guardrails never over-save?
   - Start with **Demo Mode**, hang `/orbit` on a secondary screen/iPad, or enable the opt-in metadata-only session collector? Default UI language (`zh` or `en`)?

---

## Model-Capability Split & High-Bar Advisor (Opus) Decision Table

Use this rubric to present a clear division-of-labor plan to the user:

| Work Type | Route To | Why & Guardrail |
|---|---|---|
| Daily Q&A, plain-language framing, copywriting, tiny edits (`<=1` file, `<=30` lines), receipt checks | **Hub** (fast, high-context model) | Fast turnaround; shifts to thin-hub below `30%` quota. |
| Compressing large logs / directories / long traces | **Track 1 Script** (zero LLM) | Deterministic local script summarizes to `<=2KB` before any model reads it. |
| Multi-file coding, write-run-fix debug loops, data processing, builds, automated tests | **Executor** (workhorse coding CLI like Codex) | High stamina for heavy lifting; isolated threads + SHA-256 receipt verification. |
| **High-bar only**: (1) new UI/visual/tone direction, (2) high-rework architectural forks, (3) tie-breaker after 2 failed reworks, or (4) user explicitly asks (`--priority critical`) | **Advisor** (scarce flagship like **Claude Opus**) | **High bar protects quota**: send a `<=3KB` plain-text brief with `>=2` options (`templates/ADVISOR_GATE_BRIEF.md`). **Never** send Opus to write routine code, browse raw repos, or debug everyday errors. |

## Stack Mapping Rubric

| User Situation | Recommended Adaptation |
|---|---|
| 3 tiers (fast coordinator + strong coding CLI + scarce flagship) | Classic Three-Body: **Hub** + **Executor** + **Advisor** (strict 3-gate protection, 3/5h cap). |
| Only 2 models (fast model + strong coding model) | Fast model = **Hub**; strong model = **Executor** + gated **Advisor** checkpoints with `<=3KB` compressed briefs. |
| 1 platform with multiple tiers (e.g., Flash / Sonnet / Opus) | Lightweight = **Hub**; workhorse = **Executor**; flagship (**Opus**) = **Advisor** behind high bar + 30% breaker. |
| Tight 5h quota on Advisor / Opus | Cap `advisor_gates.normal_limit` at 2–3, enforce zero-tool `<=3KB` briefs, keep `advisor_breaker_threshold_pct` at `30%`. |
