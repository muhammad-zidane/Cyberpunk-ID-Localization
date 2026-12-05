# Workflow

This project enforces an **approval-first, six-stage workflow** designed to keep game installations safe and every localization milestone verifiable. The normative agent skill specification lives in [.agents/skills/cyberpunk-localization-workflow/SKILL.md](../.agents/skills/cyberpunk-localization-workflow/SKILL.md).

## Six Stages (In Order)

1. **Explore** — Inspect workspace files, game archives (read-only), tooling compatibility, and constraints.
2. **Plan** — Define exact scope, affected files, dependencies, risks, and objective verification criteria. Separate verified facts, assumptions, and unknowns.
3. **Human Approval** — Present the concrete plan (and, when modifying localization text, an explicit Approval Checkpoint table listing file paths, entry IDs, source strings, and proposed translations) and wait for explicit authorization before making material changes.
4. **Execute** — Implement only the approved plan inside the project workspace without modifying original game files or expanding scope.
5. **Independent Review** — Have a separate reviewer inspect code, manifests, and generated reports for correctness, edge cases, and policy compliance (never treat self-review as independent review).
6. **Verification** — Run validation, round-trip checks, and source SHA-256 verification; report **Passed**, **Failed**, and **Untested** items separately using direct evidence.

## Operational Guardrails

- **No silent edits to game files:** Source archives are strictly read-only and verified via SHA-256 before and after pipeline runs.
- **No implicit scope expansion:** Installing new dependencies, repacking outside the approved target list, or deploying to the game directory requires explicit approval.
- **Honest reporting:** Automated round-trip verification proves structural data integrity, not runtime gameplay rendering. In-game runtime behavior must be stated separately as verified only after actual gameplay observation.
