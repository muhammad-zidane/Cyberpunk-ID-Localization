
---
name: cyberpunk-localization-workflow
description: Enforces a controlled, approval-based workflow for the Cyberpunk 2077 Indonesian localization project. Use when exploring, planning, implementing, reviewing, or verifying any project task.
---

# Cyberpunk Localization Workflow

## 1. Core Workflow

Follow these stages in order:

1. **Explore** — inspect the current project state, requirements, constraints, and relevant files.
2. **Plan** — prepare a concrete implementation plan, including scope, affected files, dependencies, risks, and verification criteria.
3. **Human Approval** — present the plan and wait for explicit user approval before material changes.
4. **Execute** — implement only the approved plan.
5. **Independent Review** — have a separate reviewer inspect the result when available.
6. **Verification** — run appropriate checks and report actual evidence.

Never silently skip a stage.

## 2. Approval Policy

Read-only activities may proceed without approval, including:
- Inspecting files and directories.
- Reading documentation.
- Searching and analyzing source data.
- Running non-destructive inspection commands.
- Preparing plans and recommendations.

Explicit user approval is required before:
- Creating, modifying, moving, or deleting project files that affect implementation or project data.
- Changing architecture, workflow, or technical decisions.
- Installing, updating, or removing dependencies and tools.
- Running commands that may modify the game installation or external files.
- Repacking archives or producing installable game modifications.
- Expanding the approved scope of work.

Approval must be explicit. Silence, ambiguity, or previous approval for a different task does not count.

## 3. Plan Requirements

Before requesting approval, explain:
- What will be done and why.
- Which files or directories will be affected.
- Which tools or dependencies are required.
- Potential risks and limitations.
- How success will be verified.
- Any assumptions or unresolved questions.

Separate verified facts, assumptions, and unknowns.

If important information is missing, investigate it or ask the user. Never invent technical certainty.

## 4. Execution Rules

- Follow the approved plan and scope.
- Do not introduce unrelated improvements or unnecessary complexity.
- Do not change approved architecture or requirements without renewed approval.
- Preserve original game files.
- Keep project work inside the designated workspace whenever possible.
- Prefer repeatable, reversible, and non-destructive operations.
- Stop and request approval if execution requires a material deviation.

## 5. Independent Review

After implementation:
- Review the result against the approved plan.
- Check correctness, edge cases, data integrity, and unintended changes.
- Prefer a separate reviewer agent for important milestones.
- Do not describe self-review as independent review.
- Report findings and unresolved issues honestly.

## 6. Verification

Completion requires relevant verification evidence.

- Run appropriate tests or validation checks.
- Inspect generated outputs.
- Report passed, failed, and untested checks separately.
- Never claim that something works without supporting evidence.
- If verification is impossible, explain why and identify what remains unverified.

## 7. Communication

Keep progress reports concise and sequential.

At each milestone:
- State what was completed.
- Show relevant evidence.
- Identify outstanding issues.
- Explain the next proposed action.

Do not overwhelm the user with multiple unrelated steps or decisions at once.

The user retains final authority over project scope, architecture, dependencies, and material changes.