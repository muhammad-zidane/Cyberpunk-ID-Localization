# Cyberpunk 2077 Indonesian Localization

> **Language:** **English** | [Bahasa Indonesia](README.id.md)

A non-destructive, verification-first localization tooling pipeline for **Cyberpunk 2077 (v2.5 + Phantom Liberty)** targeting Indonesian (`id-ID`) text overrides via `archive/pc/mod/`.

> **Project Status:** Active local-production pipeline. The repository contains the validated PoC, inventory/context enrichment, resumable translation, Translation Memory (TM), human-review, opt-in prompt caching / Batch API / benchmark tooling, opt-in local Hy-MT3 pilot/tag-sanitizer, and archive-assembly stages. The latest build (**v7.5**, `asm_e321e6cd`) covers **all game text categories** for both Base Game and Phantom Liberty (UI, Main Quest, Side/Minor Quests, Open World, Items/Equipment, Codex/Shards, Media/Broadcast, Voicesets) with `155,009` translated text slots.

> **Latest build:** `asm_e321e6cd` (2026-12-30) produced split Base and Phantom Liberty archives with `155,009` verified text-field edits across `3,733` files (`3,055` Base + `678` EP1; `0` conflicts), released as **v1.0.0-beta**. The human-review queue is empty (`0` pending) and all `183,899` non-empty text slots are resolved (translated, human keep-English, or DNT no-op). In-game runtime verification has **not** been performed yet. The generated archives and their underlying game-derived work data remain deliberately untracked under `dist/` and `work/`.

---

## Disclaimer

- **Unofficial Fan Project:** This project is an independent fan initiative and is **not affiliated with, endorsed by, or connected to CD PROJEKT S.A. / CD PROJEKT RED**.
- **Legitimate Game Copy Required:** Users must own a legitimate copy of *Cyberpunk 2077* (and *Phantom Liberty* if targeting `ep1` resources).
- **No Proprietary Game Assets:** This repository contains **zero** game archives (`.archive`), compiled resources (`.cr2w`), extracted game localization dumps, or third-party binaries. All extraction and repacking happens locally against the user's own installation.
- **CD PROJEKT RED Fan Content Guidelines Compliance:** Any public mod release is **100% free** with **no paywalls or paid early access**. Any optional support/donation link is strictly voluntary tip/support.

---

## Mod Installation (For Players)

- **Release Status:** **v1.0.0-beta** is available on the [GitHub Releases](https://github.com/muhammad-zidane/Cyberpunk-ID-Localization/releases) page (Base Game + Phantom Liberty text, full game categories).
- **Requirements:** A legitimate copy of *Cyberpunk 2077* v2.5 (plus *Phantom Liberty* if installing `CyberpunkID_EP1.archive`).
- **Install:** Copy `CyberpunkID_Base.archive` and `CyberpunkID_EP1.archive` into `<GAME_ROOT>/archive/pc/mod/` (do **not** install the legacy `CyberpunkID_PoC.archive`). Original game archives are never modified.
- **Verify Download Integrity (Recommended):** Before copying the `.archive` files, compare their SHA-256 hashes against `SHA256SUMS.txt` attached to the GitHub Release:
  ```powershell
  Get-FileHash CyberpunkID_Base.archive, CyberpunkID_EP1.archive -Algorithm SHA256
  ```
- **Uninstall:** Delete `CyberpunkID_Base.archive` and `CyberpunkID_EP1.archive` from `<GAME_ROOT>/archive/pc/mod/`.

---

## Key Technical Findings (`locdatamap.json`)

During Milestone 1 investigation on Cyberpunk 2077 v2.5:

1. Vanilla `lang_en_text.archive` contains two identical `62,229`-entry OnScreen files (`onscreens.json` and `onscreens_final.json`).
2. Inspecting the engine's `base\localization\locdatamap.json` and `ep1\localization\locdatamap.json` (`localizationPersistenceLocDataMap`) revealed that the game's `onscreensPath` points to **`onscreens.json`**, not `onscreens_final.json`.
3. Retargeting the PoC manifest to `base\localization\en-us\onscreens\onscreens.json` resolved the override path without requiring external script hooks.

---

## Prerequisites

1. **Node.js** (ES Modules support; tested on Node.js v26.x). Uses built-in Node.js APIs only (**zero** external npm dependencies).
2. **.NET Desktop Runtime** matching your `WolvenKit.CLI` release (e.g., .NET 8 / 9 / 10).
3. **Portable `WolvenKit.CLI`** (tested with `WolvenKit.Console` v9.1.1 from the official [WolvenKit releases](https://github.com/WolvenKit/WolvenKit/releases)):
   - Extract the portable release into `tools/wolvenkit-cli/` so `tools/wolvenkit-cli/WolvenKit.CLI.exe` exists.
   - `tools/` is gitignored and never committed.

---

## Configuration (Portable Paths)

Tracked [config/paths.json](config/paths.json) stores only relative archive paths inside the game folder (`archive/pc/content/lang_en_text.archive`, `archive/pc/ep1/lang_en_text.archive`, `archive/pc/mod`). Configure your local game installation path using **either** method:

### Option A — Local Config File (Recommended)
1. Copy [config/paths.example.json](config/paths.example.json) to `config/paths.local.json` (gitignored):
   ```json
   {
     "gameRoot": "<PATH_TO_CYBERPUNK_2077>",
     "wolvenkitCli": "tools/wolvenkit-cli/WolvenKit.CLI.exe"
   }
   ```
2. Replace `<PATH_TO_CYBERPUNK_2077>` with your local Cyberpunk 2077 installation directory.

### Option B — Environment Variable
Set `CYBERPUNK_GAME_DIR` in your shell before running scripts (`CYBERPUNK_GAME_DIR` takes precedence over `config/paths.local.json`):

```powershell
$env:CYBERPUNK_GAME_DIR = "<PATH_TO_CYBERPUNK_2077>"
```

---

## Available Scripts

All scripts are defined in [package.json](package.json) and operate strictly within `work/` and `dist/` (never modifying original game files):

| Command | Script | Behavior |
| :--- | :--- | :--- |
| `npm run hash:capture` | `scripts/hash-sources.mjs --capture` | Computes SHA-256 hashes and file sizes of the source `lang_en_text.archive` files (`base` and `ep1`) and records `modDir` presence into `work/reports/source-hashes.json`. |
| `npm run extract:sample` | `scripts/extract-sample.mjs` | Verifies source baseline freshness (`checkSourceBaselineOnly`), selectively unbundles **only** the 3 PoC sample files, serializes them to `work/sample/orig-json/`, and records `origJsonSha256` hashes. |
| `npm run validate:poc` | `scripts/validate.mjs` | Validates manifest `sampleId` references, baseline freshness (`fresh` / `stale` / `missing` / `unverifiable`), UTF-8 integrity, entry IDs, `<Rich>` tags, `{placeholder}` tokens, entry-level context-aware stage cues, and zero unintended diffs. |
| `npm run pack:poc` | `scripts/pack-poc.mjs` | Runs fail-fast manifest & freshness pre-checks, applies approved manifest edits into `work/sample/edited-json/`, runs validation, builds a zero-edit `work/roundtrip/control.archive`, and packs `dist/CyberpunkID_PoC.archive`. |
| `npm run verify:roundtrip` | `scripts/verify-roundtrip.mjs` | Validates manifest references, unbundles and re-serializes both `control.archive` and `dist/CyberpunkID_PoC.archive`, and runs a 3-tier fail-closed deep diff saved to `work/reports/roundtrip-diff.json`. |
| `npm run check:freshness` | `scripts/hash-sources.mjs --check-freshness` | Verifies that `source-hashes.json`, live source archives, `sample-extraction.json`, and `work/sample/orig-json/` all match (`fresh` vs `stale` / `missing` / `unverifiable`). |
| `npm run hash:verify` | `scripts/hash-sources.mjs --verify` | Recomputes source archive SHA-256 hashes and fails if any source archive or `modDir` status changed since capture. |
| `npm run inventory:extract` | `scripts/extract-inventory.mjs` | Verifies baseline & disk space (`>= 500 MB`), unbundles and serializes all 3,845 Base + EP1 localization files into `work/inventory/` with 1-to-1 path completeness checks (never overwrites without `--force-clean`). |
| `npm run inventory:build` | `scripts/build-inventory.mjs` | Runs a single-pass scan over completed extractions, resolves and verifies FNV1a-64 hashes via `SubtitleMap`, and emits 6 inventory reports into `work/reports/inventory/`. |
| `npm run inventory:run` | `inventory:extract && inventory:build` | Runs full inventory extraction followed by report generation. |
| `npm run context:hash:capture` | `scripts/hash-context-sources.mjs --capture` | Captures SHA-256 baselines for context source archives (`audio_1_general`, `lang_en_voice`, `basegame_4_gamedata`, `ep1_2_gamedata`) into `work/reports/context-source-hashes.json` (requires `--overwrite` to replace an existing baseline). |
| `npm run context:hash:verify` | `scripts/hash-context-sources.mjs --verify` | Verifies context source archives against `work/reports/context-source-hashes.json` and the M1–M3 text baseline. |
| `npm run context:build` | `scripts/build-context-index.mjs` | Streams `.scene`, `voiceovermap`, `stringidvariantlengthsreport`, and `cooked_journal` read-only, builds schema-validated sharded `ContextBundle` JSONL files under `work/context/bundles/`, and emits coverage/conflict reports under `work/reports/context/`. |
| `npm run translate:plan` | `scripts/run-translation-pipeline.mjs --dry-run` | Performs a 100% read-only dry-run over `work/context/bundles/*.jsonl`, projecting work packages, token estimates, deterministic `P1`/`P3` review queue sizes, and JSONL streaming throughput without calling any AI API. |
| `npm run translate:mock` | `scripts/run-translation-pipeline.mjs --provider=mock` | Runs the resumable Core Pipeline Engine using the deterministic `MockAiAdapter` into gitignored `work/translation/`. |
| `npm run batch:cli` | `scripts/batch-cli.mjs` | Polls and idempotently ingests opt-in Anthropic/OpenAI/NanoGPT Batch API results through `QaEngine`, `TmStore`, `PatchStore`, `ReviewQueue`, and `UsageQuotaGuard`. |
| `npm run batch:monitor` | `scripts/batch-monitor.mjs` | Launches a zero-dependency loopback-only (`127.0.0.1`) local web UI to monitor and poll Batch API manifests. |
| `npm run benchmark:cli` | `scripts/benchmark-cli.mjs` | Builds deterministic stratified 9-category screening datasets, runs provider benchmarks (`baseline`/`cached`), computes `FPSR`/`QPR`/`HIR`/`C_QA`, and exports blind evaluation CSVs. |
| `npm run pilot:local` | `scripts/pilot-local-hy-mt3.mjs` | Runs a deterministic pilot over the human-review queue against a local Ollama Hy-MT3 model at `127.0.0.1:11434`, writing `results.jsonl`, `report.md`, and `hasil-lengkap.md` under `work/benchmark/`; it never modifies the review queue or TM. |
| `npm run sanitize:local` | `scripts/sanitize-local-tags.mjs` | Post-processes local pilot output without calling a model: restores invariant tag attributes, repairs missing `=`, and revalidates structure into a new output directory. |
| `npm run smoke:nanogpt` | `scripts/smoke-test-nanogpt.mjs` | Runs isolated opt-in NanoGPT catalog, prompt-caching, and Batch API smoke checks under `work/smoke-test-nanogpt/`. |
| `npm run review:queue` | `scripts/review-cli.mjs` | Lists pending `P0`–`P3` human review items and records Tier-1-gated human overrides into `work/translation/`. |
| `npm run assemble:plan` | `scripts/assemble-localization.mjs --dry-run` | Performs a 100% read-only assembly plan over `decisions.jsonl`, `tm-ledger.jsonl`, `patches/*.jsonl`, and `ContextBundle`s, reporting `uniqueEntries` vs `fieldSlots` and `dntAudit` without writing to `work/` or `dist/`. |
| `npm run assemble:build` | `scripts/assemble-localization.mjs --build` | Resolves eligible translations (`qa_and_human` default or `--policy=human_approved_only`), reconstructs sparse JSONs, deserializes CR2W, verifies round-trip (`per_file_direct` default or `--full-archive`), and atomically publishes split `CyberpunkID_Base.archive` / `CyberpunkID_EP1.archive` (or `--combined`). |
| `npm test` | `node --test tests/*.test.mjs` | Runs isolated automated unit and negative tests against temporary synthetic fixtures without touching real game archives. |

### Cached State & Freshness (Disk I/O)

The translation chain spawns a fresh Node process per chunk. To avoid re-reading full append-only ledgers or re-hashing multi-GB game archives every chunk:

- Append-only state files (TM ledger, checkpoints, review queue/decisions, quota ledger, audit log, patch shards) keep a gitignored gzip sidecar `<file>.jsonl.cache.gz` carrying derived state + verified byte offset; only newly appended tail lines are read on startup, with fail-closed fallback to a full scan if the sidecar is missing or mismatched. JSONL files remain the source of truth; deleting a sidecar only forces a rebuild.
- Freshness checks cache verified archive SHA-256 digests in `work/reports/archive-hash-cache.json` keyed by path + size + `mtimeMs` with a `verifiedAt` timestamp. Any size/mtime change forces a fresh hash and still fails closed as `stale`. Force a full rehash with `--rehash` (e.g., `npm run context:hash:verify -- --rehash`) or `FORCE_FULL_HASH_VERIFY=1`; cache hits older than `HASH_CACHE_MAX_AGE_DAYS` (default `7`) print a warning. Delete `work/reports/archive-hash-cache.json` to force a rebuild. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#12-incremental-state--freshness-caches-disk-io-optimization).

---

## Verification Status (Automated vs. In-Game)

It is important to separate automated pipeline guarantees from actual in-game runtime verification:

### Automated Pipeline Verification (Passed)
- **Build v7.5 (`asm_e321e6cd`, 2026-12-30):** `3,733/3,733` output files verified via `per_file_direct` round-trip check (`155,009/155,009` edits matched, `0` conflicts, `0` unexpected diffs; `742` non-fatal `HUMAN_OVERRIDE_GLOSSARY_DRIFT` warnings; DNT hard guard blocked `9` entries / `9` slots).
- **Human Review Queue:** `0` pending; `21,082` decisions recorded in `decisions.jsonl` (latest-wins). All `183,899` non-empty text slots are resolved: `155,009` translated edits, `3,312` human keep-English, `5,827` DNT no-op, `19,751` patch-equals-source (onomatopoeia/proper nouns/verbatim).
- **Build v7.4 (`asm_aa88cac1`, 2026-12-09):** `325/325` output files verified via `per_file_direct` round-trip check (`30,624/30,624` edits matched, `0` conflicts, `0` stale glossary candidates, `0` unexpected diffs).
- **Build v7.1 (`asm_31f8b652`, 2026-12-05):** `325/325` output files verified via `per_file_direct` round-trip check (`30,302/30,302` edits matched, `0` conflicts, `0` unexpected diffs).
- **Build v0.6 (`asm_c96688af`, 2026-12-01):** `327/327` output files verified via `per_file_direct` round-trip check (`25,767/25,767` edits matched, `0` conflicts, `0` warnings, `0` unexpected diffs).
- **PoC Sample Scope:** 3 representative files (`62,389` total entries: `62,229` in `onscreens.json`, `6` in `q203_01_wakeup.json`, `154` in `q301_00_holocall_hook.json`) with `9/9` approved edits verified and `0` validation errors.
- **Non-Destructive Guarantee:** Source `lang_en_text.archive` SHA-256 hashes verified identical before and after pipeline runs.

### In-Game Runtime Verification
- **Verified in Gameplay (Cyberpunk 2077 v2.5 PoC):** The earlier PoC targeting `onscreens.json` successfully translated the **five tested main-menu labels** (`Continue`, `New game`, `Load Game`, `Settings`, `Quit Game`) inside the game.
- **Author-Reported In-Game Check (Cyberpunk 2077 v2.5 — Build v7.1 / `v0.7.1-beta`):** The author reports manual in-game testing on Build v7.1 (UI, Character Creation, and Main Quest Base). No screenshot, log, or other artifact is stored in the repository, so this claim is **not independently reproducible**; untranslated categories (Side Quests, Open World, and Phantom Liberty dialogue) were reported to fall back cleanly to English without crashing.
- **Not Yet Verified In-Game (Cyberpunk 2077 v2.5 — Build v7.5 / `v1.0.0-beta`):** The build passed automated verification (QA pipeline, Tier-1 gate, glossary/DNT checks, `per_file_direct` round-trip, and checksums) but has **not** been installed and tested inside the game yet. **In-game translation quality, dialogue context, and terminology consistency have not been manually reviewed**; this release is a technical beta.
- **Launch Smoke Test Only (Cyberpunk 2077 v2.5 — Build v7.4 / `v0.7.2-beta`):** The game was launched to the main menu without a crash. **In-game translation quality, dialogue context, and terminology consistency have not yet been manually reviewed**; verification for this release is technical (pipeline QA, Tier-1 gate, round-trip, and checksums).

---

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — RDAR/CR2W pipeline, `locdatamap.json` findings, portable config resolution, and 3-tier round-trip verification design.
- [docs/WORKFLOW.md](docs/WORKFLOW.md) — Approval-first 6-stage engineering and localization workflow.
- [docs/LOCALIZATION_STYLE_GUIDE.md](docs/LOCALIZATION_STYLE_GUIDE.md) — Indonesian localization register, tone, terminology, and formatting conventions.
- [docs/Rencana versi/VERSION_ROADMAP.md](docs/Rencana%20versi/VERSION_ROADMAP.md) — Public version-by-version release roadmap (`v0.7` to `v1.0.0-beta` / `v2.0.0` Phantom Liberty).
- [docs/panduan/ADAPTIVE_REVIEW_EXPORT.md](docs/panduan/ADAPTIVE_REVIEW_EXPORT.md) — Adaptive review export by item length tier and character budget.
- [CHANGELOG.md](CHANGELOG.md) — Release history, coverage scope, known limitations, and official SHA-256 checksums.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Contribution rules, asset prohibitions, formatting rules, and required checks.
- [SKILL.md](.agents/skills/cyberpunk-localization-workflow/SKILL.md) — Project workflow specification used for controlled execution.

---

## License

Original project code, scripts, configuration templates, and documentation in this repository are licensed under the **MIT License** — see [LICENSE](LICENSE) for full scope and third-party notices.

- **Third-Party Assets:** Cyberpunk 2077 game files, original text, and trademarks remain the property of CD PROJEKT S.A.
- **Translation Content & Mod Releases:** Original Indonesian translation text assets and distributed `.archive` mod builds are **All Rights Reserved (Free Non-Commercial Fan Release)**. Players may download and use them free of charge for personal gameplay; reuploading, mirroring, redistributing, or publishing modified versions without explicit permission is not permitted.
