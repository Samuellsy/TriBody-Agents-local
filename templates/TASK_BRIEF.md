# Single-Axis Task Brief Template

Keep each dispatch focused on **one main goal** (at most 3 tightly coupled sub-items) and under ~2 KB.

## 1. Verbatim User Request
> Paste the user's exact words without reinterpreting away critical constraints.

## 2. Intent & Non-Goals
- **Goal**: What problem this task solves.
- **Non-goals (do NOT touch)**: Files, behaviors, or refactors explicitly out of scope.

## 3. Acceptance Criteria
- **Machine-verifiable checks**:
  - [ ] Exact command(s) that must pass (e.g., `python3 -m unittest discover -s tests`)
  - [ ] Expected files/outputs or API responses
- **Human visual / taste check (if applicable)**:
  - [ ] Items to inspect visually rather than auto-reworking in loops

## 4. Verified Evidence (Optional — No Unverified Guesses)
- Observed error message, exact `file:line`, or command output.
- Do not speculate on root causes you have not observed.
