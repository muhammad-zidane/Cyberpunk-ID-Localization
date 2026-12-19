---
name: cyberpunk-translation-review
description: Review only pending P0-P3 human-review queue items from the project's review queue (exported via review-cli) and prepare review-cli-importable decision batches. Never scan the full translation corpus, never hand-edit work/translation JSONL, and never import without explicit per-batch user approval.
---

# Cyberpunk Translation Review (pending P0–P3 queue only)

## Scope — strict

This skill reviews **only pending items in the project's human-review queue**, identified by their `priority`:

- `P0_BLOCKED`
- `P1_INSUFFICIENT_CONTEXT`
- `P2_HIGH_VISIBILITY`
- `P3_QA_SAMPLING`

- Scope is defined by **membership in the review queue**, not by patch status. `P3_QA_SAMPLING` items are deterministic audit samples of slots whose patch status remains `qa_passed`; do not exclude them on the basis of `qa_passed`.
- Do not review queue items that already have a decision in `decisions.jsonl` (effective pending = queue items without a decision). Use `review-cli --list` counts as the source of truth; raw queue rows keep `status: "pending"` even after a decision exists.
- Treat the supplied/exported batch as the complete and exclusive scope for the pass.
- Do not scan, sample, re-check, or reclassify the translation corpus (`work/translation/patches/**`, `work/inventory/**`, etc.).
- Do not rerun upstream QA or create a new QA classification pass.
- Do not review unflagged slots outside the queue, even if nearby in the same file or scene.
- If no filtered export/batch is supplied, obtain one through the review CLI (see Inputs). Never substitute a full-corpus scan.
- Preserve each item's `priority`, `reasonCode`, `qaFindings`, and metadata unchanged. Do not promote, downgrade, or reclassify.

The purpose is to resolve the existing P0–P3 review queue through human-reviewed decisions recorded via `scripts/review-cli.mjs`.

## Content moderation gate and local detail report

Project rules (`docs/panduan/NEXT_SESSION_AGENT.md` §2.1, `docs/panduan/RUNNER_WRAPPER_GUIDE.md`) forbid reading or copying raw dialogue into chat, logs, or reports. Therefore:

- Every review batch MUST produce one human-readable local Markdown detail report before any approval or import:
  `work/reports/translation/review-<priority>-batch<N>-detail.md` (or a user-specified path).
- The local report is the review artifact the user checks. It must include:
  - summary counts (approved / edited / rejected / keep_english / skipped);
  - a per-item table for every item in the batch with `reviewId`, `entryKey`, `field`, `priority`, `reasonCode`/QA findings, source text, candidate translation, proposed action/translation, reason, confidence, and (for edits) the dialogue context window with speaker/addressee where available;
  - Tier-1 pre-validation status for every decided row.
- Chat output stays aggregate-only: counts, `reviewId` lists, short reasons/categories without dialogue text, and the report file path. Do not paste `sourceText`, `candidateTranslation`, or dialogue windows into chat.
- If dialogue content is needed in chat, stop and ask the user to open the local report instead. Changing this rule requires an explicit user decision and a project-rule update.

## Inputs

Obtain the review batch via the project CLI, or use a user-supplied export with the same structure:

```bash
# effective pending counts per priority
node scripts/review-cli.mjs --list --limit 0

# export a priority slice (one --priority per call)
node scripts/review-cli.mjs --export work/reports/translation/review-P1-batch.json --priority P1_INSUFFICIENT_CONTEXT --limit 100
```

Each exported item (schema `5a.1.0`) contains, where available:

- `reviewId` — canonical decision key; required for import.
- `entryKey` and `field` (`femaleVariant` or `maleVariant`) — canonical slot identity. Always keep both; dual-variant pairs must be reviewed for consistency.
- `priority` (`P0_BLOCKED` / `P1_INSUFFICIENT_CONTEXT` / `P2_HIGH_VISIBILITY` / `P3_QA_SAMPLING`)
- `reasonCode`, `qaFindings` (including `tier`, `severity`, `code`, `message`)
- `sourceText`
- `candidateTranslation` (the proposed/current Indonesian translation; may be null)
- `category`, `contextBundleRef`, optional context bundle (`sceneContext`, `voiceoverContext`, `lengthContext`)
- Decision fields to fill: `action`, `finalTranslation`, `note` (and optional `reviewer`)

If a field is missing, do not invent it. Mark the limitation and request context only when it materially affects the judgment. Prefer local dump/report scripts that resolve speaker, addressee, and neighboring lines from the inventory/context bundles.

## Review order and criteria

Priority order is the user's decision. If the user does not specify, use `P0_BLOCKED` → `P1_INSUFFICIENT_CONTEXT` → `P2_HIGH_VISIBILITY` → `P3_QA_SAMPLING`. Within a batch, preserve the input/export order unless the user requests otherwise.

Remember priority meanings:
- `P0_BLOCKED`: Tier-1 structural or Tier-2 glossary/DNT errors that exhausted retries.
- `P1_INSUFFICIENT_CONTEXT`: context risk (`insufficient_context`, `ambiguous`, `inferred_vo_only`, uncertainty, `[db_db]` WEM review).
- `P2_HIGH_VISIBILITY`: soft warnings (CPS/length ratio/verbatim English/`[db_db]` deferred review); may be false positives.
- `P3_QA_SAMPLING`: deterministic audit sample of `qa_passed` slots; not a defect flag by itself.

Assess only the in-scope items against:

1. **Accuracy** — meaning, intent, nuance, and information preserved; no omission, addition, or meaning shift.
2. **Fluency** — natural Indonesian grammar, diction, syntax, register, and dialogue flow.
3. **Consistency** — terminology, names, pronouns, and character voice follow the project's glossary and conventions.
4. **Contextual accuracy** — wording fits speaker, addressee, scene, relationship, and Cyberpunk setting.
5. **Technical integrity** — placeholders, variables, markup, tags, control codes, newlines, and formatting intact.

Reference `docs/LOCALIZATION_STYLE_GUIDE.md` and `config/glossary/seed-glossary.json`:
- Keep-English and contextual terms per the style guide (e.g. `Cyberware`, `Netrunner`, `Fixer`, `Ripperdoc`, `choom`, `eddies`, `chrome`), plus hard DNT rules (EULA, credits person/crew, raw debug JSON, debug-prefix entries, chicken-test files).
- Tier 1 markup rules: `<Rich>`, `<kiroshi>` (`l`/`o` verbatim, translate `t`/`b`/`a` only), `<mothertongue>` (`l`/`m` verbatim, translate `b`/`a` only), `<Input>`, `<Image>` verbatim, placeholders (`{int_0}`, `{COST,number,integer}`) and newline counts identical.
- Stage cues such as `[Jack out]`, `[Join game]`, `[Signal Reed]` must stay **verbatim** from the source.
- Dialogue register is per character (e.g. street/close: casual; corporate/officials: structured and distant); do not force one pronoun pattern across all characters.
- Dual-variant entries (`femaleVariant`/`maleVariant`) must be reviewed as an aligned pair.
- Lines whose candidate translates a physical action verb must be checked against the surrounding dialogue window (project convention: ±8 lines) before deciding.

UI text should generally use clear, consistent Indonesian; dialogue should sound natural and fit the speaker.

## Review principles

- Distinguish objective defects from optional stylistic preferences.
- Do not rewrite a string merely because another wording is possible.
- Prefer the smallest correction that fixes the identified issue.
- Never invent lore, speaker intent, scene details, or missing context.
- Separate evidence from assumptions; state uncertainty explicitly.
- Give a confidence level (`high`, `medium`, `low`) with a short reason.
- Do not inflate priority. Preserve the existing `priority`; if it appears inconsistent with the observed issue, note it to the user without changing it.
- If the candidate translation is acceptable despite being flagged, recommend `approved` and explain briefly. Do not force a change.
- Do not translate source text that is already correct or modify unrelated slots.
- Do not alter or re-decide previously agreed decisions unless the user explicitly requests a re-decide.

## Decisions and human approval

Never import, write back, or apply changes automatically. Workflow per batch:

1. Write the mandatory local Markdown detail report for the batch (see Content moderation gate) and present the aggregate summary, report path, and proposed decisions in chat.
2. Wait for explicit user approval for that batch (after the user has checked the local report).
3. Only after approval, prepare the import JSON and import the decision batch through `review-cli`.

"Continue until done" or similar instructions authorize drafting/continuing work, not skipping the per-batch approval gate. Approval applies only to the exact `reviewId` (and `field`) and exact `finalTranslation` the user approved. Do not interpret silence, ambiguity, or general approval of the review as permission to import.

User decisions map to CLI `action` values (`scripts/review-cli.mjs --action`, `schemas/review-queue-item.schema.json`):

| User decision | CLI `action` | Meaning / import handling |
|---|---|---|
| `APPROVE` | `approved` | Accept `candidateTranslation` as-is; leave `finalTranslation` empty. |
| `EDIT` | `edited` | Use the user-approved replacement in `finalTranslation`; show the revised proposal and wait for approval. |
| `KEEP_ENGLISH` | `keep_english` | Keep the English source text (e.g. DNT/person name/stage cue), not "retain current Indonesian". |
| `REJECT` | `rejected` | Reject the candidate; still recorded — resolves the queue item, feeds rejection memory, and excludes the slot in assembly. |
| `SKIP` | (leave row unfilled) | Defer without changing; keep `action` empty; excluded from the import file by the importer. |

Notes:
- "Keep current candidate translation" is `approved`, not a separate action.
- `rejected` rows must still be included in the import batch; do not drop them.
- Only `SKIP`/pending/ambiguous rows remain unfilled.

## Output format

The per-item table below goes into the **local Markdown detail report** (`work/reports/translation/review-<priority>-batch<N>-detail.md`). In chat, present only the aggregate summary: counts, report file path, and decided `reviewId`s with short non-dialogue reasons.

Group items by existing `priority` (or the user's chosen pass), including only in-scope items. For each item in the local report, use:

| Field | Content |
|---|---|
| reviewId | Exact `reviewId` |
| Priority | Existing priority label; unchanged |
| entryKey / field | Exact slot identity (`field` required) |
| Source | `sourceText` (only if in-chat display is authorized; otherwise see local report) |
| Candidate | `candidateTranslation` or `null` (same moderation rule) |
| Reason / QA findings | `reasonCode` and relevant `qaFindings` codes/messages |
| Finding | Specific defect, or why the candidate is acceptable |
| Evidence / assumptions | What is directly supported vs inferred |
| Proposed action / translation | `approved` / `edited` / `keep_english` / `rejected` (+ minimal replacement when edited), or `No change` |
| Confidence | High / Medium / Low, with brief reason |
| Decision needed | APPROVE / EDIT / KEEP_ENGLISH / REJECT / SKIP |

Never omit `reviewId`, `entryKey`, or `field`. Preserve technical tokens exactly.

## Import preparation (only after explicit approval)

Use the review CLI; never hand-edit `work/translation/reviews/*.jsonl`, `decisions.jsonl`, patch shards, or TM ledgers. The import JSON is machine-only and is created only after explicit approval; it is not a review artifact and the user does not need to read it.

1. Build the import batch from the exported batch structure (schema `5a.1.0`), preserving all original row fields (`reviewId`, `priority`, `reasonCode`, `entryKey`, `field`, `category`, `sourceText`, `candidateTranslation`, `qaFindings`, ...) and filling `action`, `finalTranslation`, `note` only for decided rows:
   ```json
   {
     "schemaVersion": "5a.1.0",
     "exportedAt": "...",
     "count": 100,
     "items": [
       { "reviewId": "rev_...", "action": "approved", "finalTranslation": "", "note": "..." }
     ]
   }
   ```
   Keep the full exported row fields; `--import` reads `doc.items` and uses `row.reviewId`, `row.action`, `row.finalTranslation`, `row.note` (optional `row.reviewer`).
2. Include every explicitly decided item, including `rejected` and `keep_english`. Leave `SKIP`/undecided rows with empty `action` (the importer counts them in `skippedUnfilled`).
3. Pre-validate every row against the Tier-1 Hard Structural Gate (`validateTier1StructuralGate`) before import; `rejected` rows are exempt. Report zero failures; never import a draft with Tier-1 failures.
4. Verify every `reviewId` in edits belongs to the intended batch and matches the intended item. Prefer index-keyed drafting from the dump (avoid ID-typo risk) and cross-check against the exported batch and dump before reporting/importing.
5. Report `reviewId`, original/candidate identity, approved replacement (if any), unchanged priority, and approval status only for rows the user approved/adjusted.

Do not run the import unless the user separately and explicitly authorizes it after reviewing the report. Then run:

```bash
node scripts/review-cli.mjs --import work/reports/translation/<approved-batch>.json
```

## Post-import verification

After an authorized import, verify using CLI outputs/aggregates (not by scanning patch shards):

- `--import` result: `applied`, `skippedUnfilled`, `totalRows`; zero Tier-1 failures/errors.
- Effective pending counts by priority via `node scripts/review-cli.mjs --list --limit 0`, and expected reduction matching the imported rows.
- Confirm only the approved `reviewId` decisions were added (append-only decisions; later decision wins on load).
- Report any mismatch immediately; never silently repair unrelated records or hand-edit JSONL.

## Guardrail checklist

Before doing any work, confirm internally:

1. Is the input explicitly the existing pending P0–P3 review queue/export (via `review-cli` or user-provided equivalent)?
2. Am I limiting every operation to those supplied items?
3. Am I treating `P3_QA_SAMPLING` as in scope (possible `qa_passed` patches) and excluding only items not in the queue or already decided?
4. Am I preserving existing priority labels and metadata?
5. Have I written the mandatory local Markdown detail report and kept raw dialogue out of chat?
6. Am I waiting for explicit per-batch approval (after the user checks the report) before import, and using `review-cli --import` only (no JSONL hand-edits)?

If any answer is no, stop and request the correct filtered input or clarification. Never fall back to full-corpus review.
