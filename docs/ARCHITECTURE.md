# Architecture

This document describes the technical architecture of the **Cyberpunk-ID-Localization** pipeline and its verification guarantees.

## 1. REDengine 4 Localization Storage

Cyberpunk 2077 stores English text in two `RDAR` v12 archives (compressed with Oodle Kraken `KARK`) containing serialized `CR2W` v195 `JsonResource` files:

- **Base Game:** `<GAME_ROOT>/archive/pc/content/lang_en_text.archive`
- **Phantom Liberty (EP1):** `<GAME_ROOT>/archive/pc/ep1/lang_en_text.archive`

Inside these archives, localization resources fall into two primary schemas:

1. **OnScreen (`localizationPersistenceOnScreenEntries`)** — UI labels, menus, items, perks, codex entries, and shards (`primaryKey`, `secondaryKey`, `femaleVariant`, `maleVariant`).
2. **Subtitles (`localizationPersistenceSubtitleEntries`)** — Dialogue lines (`stringId`, `femaleVariant`, `maleVariant`).

### `locdatamap.json` Discovery (`onscreens.json` vs. `onscreens_final.json`)

The base archive contains two byte-identical `62,229`-entry OnScreen resources: `base\localization\en-us\onscreens\onscreens.json` and `base\localization\en-us\onscreens\onscreens_final.json`.

- In initial Milestone 1 testing, overriding only `onscreens_final.json` produced no visible main-menu changes in Cyberpunk 2077 v2.5.
- Read-only inspection of `base\localization\locdatamap.json` and `ep1\localization\locdatamap.json` (`localizationPersistenceLocDataMap`) in the game's `audio_1_general.archive` files showed that the engine's `onscreensPath` for `en-us` (and all other languages) points to **`onscreens.json`**, not `onscreens_final.json`.
- Updating the PoC target to `base\localization\en-us\onscreens\onscreens.json` confirmed that native `.archive` overrides in `archive/pc/mod/` are loaded by Cyberpunk 2077 v2.5 for the tested main-menu labels.

## 2. Portable Path Resolution

All scripts load configuration via `scripts/lib/load-config.mjs`:

1. Read tracked defaults from `config/paths.json` (which contains `gameRoot: null` and relative archive subpaths only).
2. Overlay `config/paths.local.json` if present (gitignored).
3. Resolve `gameRoot` with precedence: `CYBERPUNK_GAME_DIR` environment variable → `config/paths.local.json` → `config/paths.json`.
4. Resolve `sourceArchives` and `modDir` relative to `gameRoot`. Scripts that only operate on local `work/` and `dist/` directories (`validate.mjs`, `pack-poc.mjs`, `verify-roundtrip.mjs`) run with `requireGameRoot: false`, while game-reading scripts (`hash-sources.mjs`, `extract-sample.mjs`) fail fast if `gameRoot` is missing.

## 3. Pipeline Stages

```text
[Source Archives (Read-Only)]
        │
        ▼  hash-sources.mjs --capture
[work/reports/source-hashes.json]  (baseline SHA-256 + modDir state)
        │
        ▼  extract-sample.mjs (WolvenKit.CLI unbundle -r + convert serialize)
[work/sample/orig-json/]           (immutable ground-truth JSON)
        │
        ├──(zero-edit)──▶ [WolvenKit.CLI convert deserialize + pack] ──▶ work/roundtrip/control.archive
        │
        ▼  pack-poc.mjs (apply config/poc-changes.json into work/sample/edited-json/)
        │
        ▼  validate.mjs (UTF-8, IDs, <Rich>, {placeholders}, [...], zero unintended diffs)
        │
        ▼  WolvenKit.CLI convert deserialize + pack
[dist/CyberpunkID_PoC.archive]
        │
        ▼  verify-roundtrip.mjs (unbundle + serialize both archives + 3-tier deep diff)
[work/reports/roundtrip-diff.json]
        │
        ▼  hash-sources.mjs --verify
[SHA-256 Parity Confirmed]
```

### Key CLI Behavior Note (`WolvenKit.CLI` v9.1.1)

When unbundling standalone packed archives (`control.archive` and `dist/CyberpunkID_PoC.archive`) without a `-r` / `-w` filter, `verify-roundtrip.mjs` intentionally omits `-gp <gameRoot>`. Passing `-gp` without a filter causes `WolvenKit.CLI` v9.1.1 to enumerate and unbundle base game archives instead of isolating the target `.archive`.

## 4. Verification Guarantees

### Non-Destructive Source Integrity & Baseline Freshness
`scripts/hash-sources.mjs` and `scripts/lib/baseline-freshness.mjs` stream SHA-256 digests and sizes for both source `lang_en_text.archive` files before extraction and verify 100% parity after pipeline execution. Original game archives are never modified.

- **Bootstrap-safe extraction:** `extract-sample.mjs` checks `checkSourceBaselineOnly()` (`source-hashes.json` vs live archives) before extracting, avoiding circular dependencies with prior extraction reports while recording `sourceArchives` and per-file `origJsonSha256` digests in `work/reports/sample-extraction.json`.
- **Explicit freshness statuses:** `checkBaselineFreshness()` (used by `check:freshness`, `validate:poc`, and `pack:poc`) distinguishes **`fresh`**, **`stale`** (source archive, baseline, or `orig-json` changed), **`missing`** (missing baseline/extraction/`orig-json`), and **`unverifiable`** (`gameRoot` unset or live source archive inaccessible).
- **Stat-keyed hash cache:** Live verification reuses a previously verified SHA-256 when path, byte size, and `mtimeMs` are unchanged (`work/reports/archive-hash-cache.json`, see §12). Any stat change forces a fresh hash, so stale sources still fail closed; delete the cache file to force a full rehash.

### Validation (`scripts/validate.mjs` & `scripts/lib/validation-rules.mjs`)
- Enforces manifest reference integrity (`validateManifestReferences`: registered `sampleId`, matching `relativePath`, unique `change.id`, no duplicate `(sampleId, index, field)` targets) before editing or packing.
- Rejects `U+FFFD` replacement characters introduced during edits.
- Verifies exact array lengths, entry indices, and `primaryKey` / `secondaryKey` / `stringId` identity on both original and edited JSON.
- Enforces sequence parity for `<Rich ...>` / `</Rich>` tags and `{placeholder}` tokens.
- Parses `[` / `]` stage cues character-by-character at the **entry level** (`validateStageCues`), rejecting unbalanced, empty, nested, or collapsed cues while checking repeated-cue consistency within matching line contexts (`line-prefix` vs `inline`) and preserving rare unbalanced vanilla strings.
- Performs a full recursive tree diff between `orig-json` and `edited-json` outside manifest-approved paths.

### 3-Tier Fail-Closed Round-Trip Diff (`scripts/verify-roundtrip.mjs`)
Binary CR2W/Oodle re-serialization is not guaranteed to be byte-identical, so data integrity is proven structurally across three complementary comparisons after unbundling and re-serializing both `control.archive` and `dist/CyberpunkID_PoC.archive`:

1. **Archive Path Parity:** Both archives must unbundle to the exact 3 expected relative paths (no missing or extra files).
2. **`orig-vs-control` (Zero-Edit Baseline):** Isolates serializer wrapper metadata (`$.Header.ExportedDateTime` and `$.Header.ArchiveFileName`, recorded explicitly in `metadataWrapperDiffs`) and requires `controlPayloadDiffs === 0` everywhere else.
3. **`control-vs-edited` (Same-Serializer Baseline):** Ensures zero unexpected differences (`unexpectedControlVsEditedDiffs === 0`) anywhere outside approved manifest targets and wrapper timestamps/paths.
4. **`orig-vs-edited` (`$.Data` Payload Proof):** Verifies every single entry in `$.Data` across all 3 files (`62,389` entries total) matches `expectedOld` → `newValue` on the 9 approved fields (`9/9`) with `unexpectedPayloadDiffs === 0`.

## 5. Verification Boundary (Automated vs. In-Game)

- **Automated Proof:** All 3 sample files (`onscreens.json`, `q203_01_wakeup.json`, `q301_00_holocall_hook.json`) pass structural validation and 3-tier round-trip parity.
- **In-Game Proof (Cyberpunk 2077 v2.5):** The 5 main-menu labels in `onscreens.json` were verified visually in-game after manual deployment to `archive/pc/mod/`.
- **Pending Runtime Proof:** Subtitle entries (`q203_01_wakeup.json` and `q301_00_holocall_hook.json`) have **not** yet been verified in gameplay.

## 6. Full Localization Inventory (Milestone 3)

`scripts/extract-inventory.mjs` and `scripts/build-inventory.mjs` analyze all 3,845 localization files (`3,128` base + `717` EP1) into gitignored `work/reports/inventory/` without modifying game archives:

- **Safe Extraction (`extract-inventory.mjs`):** Checks baseline freshness and free disk space (`>= 500 MB`), refuses to overwrite non-empty `work/inventory/` targets without `--force-clean` (with canonical path validation restricted to subdirectories inside `work/inventory/`), handles `.bin` CR2W files via temporary `.json`-extension staging, and records `in_progress` / `failed_partial` / `completed` status with 1-to-1 path completeness checks.
- **FNV1a-64 Hash Resolution (`inventory-classifier.mjs`):** Resolves WolvenKit-unresolved numeric hashes against `SubtitleMap` using unsigned 64-bit FNV1a verification, detecting collisions and `subtitleGroup` mismatches.
- **Single Source of Metrics (`inventory-metrics.mjs`):** Performs one deterministic file-by-file pass into a single canonical accumulator, separating exact-match `uniqueTexts` from `normalizedUniqueTexts`, excluding duplicate inactive `onscreens_final.json` files from active totals, and explicitly flagging missing speaker/context metadata as `insufficient_data` in `complexity-report.json`.

## 7. Context Enrichment & Schema Contracts (Milestone 4 — Phase 4A)

Phase 4A introduces read-only context indexing and formal JSON Schema Draft 2020-12 contracts (`schemas/*.schema.json`) without modifying M1–M3 scripts or performing mass translation:

- **Fail-Closed Schema Validator (`scripts/lib/schema-validator.mjs`):** Validates against an explicit Draft 2020-12 keyword allowlist (`$schema`, `$id`, `title`, `description`, `type`, `enum`, `const`, `required`, `properties`, `additionalProperties`, `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`, `minProperties`, `oneOf`, `anyOf`, `$defs`, local `#/$defs/...` `$ref`). Any unsupported keyword or non-local `$ref` throws an explicit error rather than being silently ignored.
- **Context Baseline (`scripts/hash-context-sources.mjs` & `scripts/lib/context-baseline.mjs`):** Tracks SHA-256 digests for `audio_1_general.archive`, `lang_en_voice.archive`, `basegame_4_gamedata.archive`, and `ep1_2_gamedata.archive` in `work/reports/context-source-hashes.json`, refusing overwrite without `--overwrite` and failing closed on `stale`, `missing`, or `unverifiable` baselines.
- **Deterministic Context Resolver (`scripts/lib/context-extractors.mjs` & `scripts/lib/context-resolver.mjs`):**
  - Resolves `.scene` (`scnSceneResource`) by `locstringId.ruid`, applying `canonical > versioned_patch > versioned_gold` strictly within identical normalized scene families, preserving raw actor IDs and empirically verified `playerGenderMask` (`1=male_v`, `2=female_v`, `3=both`, `0=none`), and marking cross-scene or unnormalized conflicts as `ambiguous`.
  - Aggregates multi-chunk `voiceovermap*.json` channels without overwriting (recording `hasGenderedVo` conflicts and keeping `inferredSpeakerHint` strictly `inferred_unverified`), extracts `locVoiceoverLengthMap` (`femaleLength`/`maleLength`), and maps `cooked_journal.journal` `LocKey#<primaryKey>` distinctly as `direct_verified_journal`.

## 8. Core Pipeline Engine (Milestone 4 — Phase 4B)

Phase 4B builds the resumable translation orchestration, QA, TM, and review infrastructure under `config/translation-pipeline.json` and `work/translation/` using zero external dependencies (`MockAiAdapter` only; no live AI API calls):

- **Atomic Storage & Recovery (`scripts/lib/translation-storage.mjs`):** Writes JSON atomically (`.tmp` + `fsync` + `rename`), appends JSONL with per-record `recordSha256`, quarantines only torn trailing lines while **failing closed** on mid-file corruption (`CorruptedJsonlMidFileError`), enforces Windows-safe `run.lock` (`ESRCH`-only stale PID reclaim on the same host), and provides `loadIncrementalJsonl` sidecar/tail-read loading for append-only state (§12).
- **Two-Level Fingerprinting (`scripts/lib/translation-orchestrator.mjs`):** Separates `entryFingerprint` (source hash, `ContextBundle` hash, canonical `glossaryVersion`, prompt/QA/schema/adapter/model versions) from `packageFingerprint` (grouping algorithm version, batch limits, overlap hash, ordered entry fingerprints) so stale results are never reused silently.
- **Two-Phase QA & Human Review (`scripts/lib/qa-engine.mjs`, `scripts/lib/review-queue.mjs`):** Reuses M2 `validation-rules.mjs` as a universal Tier 1 Hard Structural Gate (including human overrides and TM), enforces Rank 0 DNT Hard Guard (`LEGAL_EULA_DNT`, `RAW_DEBUG_JSON_DNT`, `CREDITS_PERSON_OR_CREW_DNT`, `CHICKEN_TEST_FILE_DNT`, `DEBUG_PREFIX_ENTRY_DNT`) and Glossary compliance, keeps uncalibrated CPS/length checks and non-DNT `[db_db]` flags (`DEBUG_TAG_REQUIRES_HUMAN_REVIEW`) as Tier 2 `warning`s routing to human review, routes all `insufficient_context`/`ambiguous`/`inferred_vo_only` entries as well as WEM-backed `[db_db]` entries (`isWemDebugTagP1Review`) explicitly to `P1_INSUFFICIENT_CONTEXT`, aligns dual-variant wave assignment and orchestrator reconciliation per slot (`assignProductionWave` only places an entry in `wave0_dnt_legal` when all non-empty slots are DNT), and applies deterministic `1%` (`0.01`) hash-based `P3_QA_SAMPLING`.

## 9. Translation Assembler (Milestone 4 — Phase 4C)

Phase 4C assembles validated localization outputs into sparse Cyberpunk 2077 mod archives without modifying `work/inventory/`, `work/context/`, or game files:

- **DNT Hard Guard & Multi-Source Precedence (`scripts/lib/assembly-resolver.mjs`):** Evaluates Rank 0 DNT hard guard (`evaluateDntHardGuard`: `LEGAL_EULA_DNT`, `RAW_DEBUG_JSON_DNT`, `CREDITS_PERSON_OR_CREW_DNT`, fail-closed `CHICKEN_TEST_FILE_DNT` requiring non-empty `candidateScenes` + `selectedScenePath` membership + `>= 2` distinct scenes for `multiSceneShared` + no `.wem` path, and entry-level `DEBUG_PREFIX_ENTRY_DNT` for `[db_db]` prefixes without `.wem` path and excluding the 4 normalized deferred K4 files) before any candidate resolution (suppressing patches, TM, and human overrides unless an explicit human-approved exception exists, with full `dntAudit` summary + digest, and set-union `unchangedOrExcluded` accounting for asymmetric dual-variant entries). WEM audio protection (`inspectWemAudioEvidence` / `hasMappedWemAudio`) inspects `ContextBundle` (`voiceoverContext.chunkRecords` strict `.wem` basenames and `lengthContext` finite positive durations) rather than opening binary `.archive` files at runtime, rejecting `voiceovermap` evidence that lacks valid `.wem` paths. Then resolves `decisions.jsonl` / `human_override` > `TranslationPatchRecord` (`qa_and_human` default or `human_approved_only`) > TM fallback, failing closed on hard conflicts, stale hashes, Tier 1 violations (including `\n` parity in `checkTier1TmIntegrity`), or non-patchable targets.
- **Sparse Reconstruction & Numeric-Hash `.bin` Support (`scripts/lib/assembly-reconstructor.mjs`):** Reconstructs only files with effective edits from read-only `work/inventory/json/` using verified `resolvedPath`s (preserving FNV1a-64 hashes for all 41 `subtitle_map_fnv1a64` files) inside guarded `work/assembly/` subdirectories.
- **Chunked Packing, Round-Trip Verification, & Crash-Safe Atomic Publish (`scripts/lib/assembly-packer.mjs`):** Deserializes CR2W in checkpointed chunks, verifies 100% of files via `per_file_direct` (default) or `full_archive` (3-tier with `control.archive`), publishes split `CyberpunkID_Base.archive` / `CyberpunkID_EP1.archive` (or `--combined`) via a transactional `.publish-tx` journal with automatic rollback on pre-commit crashes, and writes schema-validated `assembly-manifest.json` + `assembly-report.md`.

## 10. Prompt Caching, Multi-Provider Batch API, Hardening, & Local Monitor (Post-Phase 4C)

Extensions added after Phase 4C remain strictly additive/opt-in (preserving zero external npm dependencies and Tier-1 QA / DNT / TM guarantees):

- **Prompt Caching & Extended Telemetry (`scripts/lib/prompt-compiler.mjs`, `scripts/lib/http-ai-adapter.mjs`, `scripts/lib/quota-guard.mjs`, `schemas/ai-envelope.schema.json`):** Splits prompt construction into a byte-identical static `systemPrompt` per `registerPolicy` and dynamic `userPayload`, with opt-in `promptCaching` / `staticGlossaryBlock` / `explicitSystemCacheControl` support and backward-compatible `usage-ledger.jsonl` telemetry (`cachedInputTokens`, `cacheCreationTokens`, `executionMode`, `batchId`).
- **Multi-Provider & Resumable Batch API (`config/translation-pipeline.json`, `scripts/lib/batch-orchestrator.mjs`, `scripts/batch-cli.mjs`):** Adds `anthropic`, `openai`, and `nanogpt` provider templates (all `enabled: false`, `autoFallback: false`, `requiresExplicitApproval: true`) alongside a resumable `submit` → `status`/`poll` → `ingest` state machine that routes every ingested item through `QaEngine` (Tier-1 Hard Gate v2) → `TmStore` → `PatchStore` → `ReviewQueue`.
- **Idempotency & Crash Recovery Hardening (`scripts/lib/translation-orchestrator.mjs`, `scripts/lib/batch-orchestrator.mjs`):** Recovers append-only state at startup (`audit-log.jsonl`, checkpoints, TM/review/quota ledgers via incremental sidecars, and lazily per `patches/<shard>.jsonl`), quarantining torn trailing lines while failing closed on `CorruptedJsonlMidFileError`, buffers review/TM/patch outputs (`stagedOutputs`) during QA retry loops before flushing, checks existing `patchId`s before shard appends to prevent duplicate/conflicting patches across non-deterministic resumes, and guards `ingestBatchResults` with `acquireRunLock` / `releaseRunLock`.
- **Benchmark Harness & Local Batch API Monitor (`scripts/lib/benchmark-harness.mjs`, `scripts/benchmark-cli.mjs`, `scripts/lib/batch-monitor-server.mjs`, `scripts/batch-monitor.mjs`, `scripts/monitor-ui/`):** Provides deterministic 9-category stratified dataset extraction (`screening.jsonl`), experiment execution, and blind evaluation CSV export; plus a loopback-only (`127.0.0.1` / `localhost` / `::1`) pure-CSS ops console (`GET /api/batches`, `GET /api/batches/:id`, `POST /api/batches/:id/poll`, `POST /api/batches/poll-active`) enforced with `Host` validation, per-session CSRF token (`X-Monitor-Token`), `redactSecret` redaction, and per-batch poll locks.

## 11. Local Hy-MT3 Pilot & Tag Sanitizer (Opt-In Local Tooling)

Post-Phase 4C additions for cost-free bulk experimentation remain isolated from production state:

- **Local pilot (`scripts/pilot-local-hy-mt3.mjs`, `npm run pilot:local`):** Deterministically samples the human-review queue, calls a local Ollama Hy-MT3 model at `http://127.0.0.1:11434`, applies the production placeholder/tag/glossary/length heuristics, and writes `results.jsonl`, `report.md`, and `hasil-lengkap.md` under `work/benchmark/`. It does not write `work/translation/`, TM, patches, or `dist/`.
- **Tag sanitizer (`scripts/sanitize-local-tags.mjs`, `npm run sanitize:local`):** A no-model post-processor over `scripts/lib/tag-sanitizer.mjs` that restores invariant attributes (`o`, `m`, `l`, `id`, `context`, `actionName`, `size`, `width`, `height`), repairs missing `=` and quote artifacts, moves a clear `<kiroshi>` translation from `o` to `t`, and revalidates into a new output directory without overwriting raw results.
- **Review integration (`review-cli --enqueue-local`):** Imports only `validation.status = pass` candidates into the human-review queue after schema validation and `entryKey::field` deduplication; `--dry-run` validates and counts without writing. Imported rows remain candidates, not TM entries or approved patches.

## 12. Incremental State & Freshness Caches (Disk I/O Optimization)

The chain wrapper launches a fresh `node` process per chunk, so startup must not re-read full append-only ledgers or re-hash multi-GB game archives on every chunk (2026-12-17 fix, commit `9d275c2`):

- **Incremental JSONL sidecars (`loadIncrementalJsonl` in `scripts/lib/translation-storage.mjs`):** TM ledger, checkpoints, review queue, decisions, quota ledger, audit log, and patch shards keep a gzip sidecar (`<file>.jsonl.cache.gz`) storing derived state plus the byte offset and SHA-256 of the last reflected line. On startup the boundary is verified and only appended tail bytes are read/validated; a missing or mismatched sidecar falls back to a full fail-closed scan. Torn trailing lines are still quarantined and truncated, and mid-file corruption still throws `CorruptedJsonlMidFileError`. JSONL files remain the append-only source of truth; deleting a sidecar only forces a rebuild.
- **Lazy TM index (`scripts/lib/tm-store.mjs`):** The TM sidecar stores lookup keys as byte offsets into `tm-ledger.jsonl`; matching records are read on demand and cached per process instead of parsing the full ledger.
- **Stat-keyed archive hash cache (`hashFileSha256Cached` in `scripts/lib/baseline-freshness.mjs`):** Freshness checks cache verified archive SHA-256 digests in `work/reports/archive-hash-cache.json` keyed by normalized path + byte size + `mtimeMs`, along with `verifiedAt` (last fresh hash time). Unchanged archives reuse the verified digest, avoiding ~16 GB of archive re-reads per chunk; any size/mtime change forces a fresh hash and still reports `stale` on mismatch. Because metadata-preserving content edits cannot be detected by a stat-keyed cache, full verification remains available and is periodically encouraged:
  - Force a full rehash with `--rehash` (`npm run context:hash:verify -- --rehash`, `npm run check:freshness -- --rehash`, or `node scripts/run-translation-pipeline.mjs --rehash ...`) or `FORCE_FULL_HASH_VERIFY=1` in the environment; this bypasses cache hits and refreshes `verifiedAt`.
  - Cache hits older than `HASH_CACHE_MAX_AGE_DAYS` (default `7`) emit a warning in `check:freshness` / `context:hash:verify` output; warnings do not fail the check.
  - Delete `work/reports/archive-hash-cache.json` to force a full rehash (e.g., after restoring an original mtime or for a manual audit). `hash:capture`, `hash:verify`, and `context:hash:capture` compute hashes directly; `check:freshness`, `context:hash:verify`, and pipeline startup use the cache.
- **Expected I/O:** a steady-state chunk reads roughly the sidecar set + streamed bundle prefix (~80–120 MB per chunk) instead of ~16 GB of game archives.
