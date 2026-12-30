# Changelog

All notable releases of **Cyberpunk 2077 Indonesian Localization (`id-ID`)** are documented in this file.

## [1.0.0-beta] - 2026-12-30 (Beta)

### Scope & Coverage
- **Build ID:** `asm_e321e6cd` (split Base + Phantom Liberty archive mode, `--allow-prior-glossary`).
- **Translated Content:** **All game text categories** for Base Game and Phantom Liberty — UI & menus, Main Quests, Side Quests, Minor Quests, Open World (gigs, scenes, vendors, activities), Items/Equipment, Gameplay Systems, Codex/Shards/Lore, Media/Broadcast, Voicesets, and onscreen entries.
- **Statistics:** `155,009` verified text-field edits across `3,733` files (`3,055` Base + `678` EP1) — ~84.3% of `183,899` total non-empty text slots (`150,188` unique entries with edits).
- **Human Review Queue:** `0` pending; `21,082` decisions recorded in `decisions.jsonl` (latest-wins). All `183,899` non-empty slots resolved: `155,009` translated edits, `3,312` human keep-English, `5,827` DNT no-op, `19,751` patch-equals-source (onomatopoeia/proper nouns/verbatim).
- **Changes since `0.7.2-beta`:** `+124,385` edits and `+3,408` files. Full-game translation pipeline completed (Phase B `needs_review_unkeyed` + 12 remaining scopes, 2026-12-19); P1 review batches (2026-12-20 to 2026-12-27), P2 batches 1–24, and P3 batches 1–9 (1,200 items) resolved; 14 legacy glossary-DNT blockers and 36 residual slots (15 glossary-fail + 21 rejected-recovery) fixed.

### Release Assets & SHA-256 Checksums
| File | Size | SHA-256 |
| :--- | ---: | :--- |
| `CyberpunkID_Base.archive` | `6,348,800` bytes | `607F80DEF300AE8C2724A1383B907C9ACD7A8B410A31302C2AFC6D9143F5514F` |
| `CyberpunkID_EP1.archive` | `1,826,816` bytes | `6A974C2B95C30B4EFD74AAC794E2957326626D9125ED1A1E337F864BAF234451` |

### Verification
- **Automated Round-Trip (`WolvenKit.CLI`):** `3,733/3,733` files and `155,009/155,009` edits verified via `per_file_direct` (`0` conflicts, `0` unexpected payload diffs; `742` non-fatal `HUMAN_OVERRIDE_GLOSSARY_DRIFT` warnings; DNT hard guard blocked `9` entries / `9` slots).
- **Tier-1 Hard Gate & Glossary/DNT:** `0` failures across every reviewed batch; `0` pending review items.
- **In-Game Translation Review:** **Not yet performed.** The build has not been installed and tested inside the game; translation quality, dialogue context, and terminology consistency inside actual gameplay have not been manually verified. This is a technical beta release.

### Known Limitations
- In-game runtime verification (installation, gameplay, dialogue flow, UI rendering) is **not yet done**; this release is verified technically only.
- `2,453` legacy `needs_human_review` patches remain excluded from assembly (`excluded_status_needs_human_review`); the affected slots are covered by newer eligible patches or are patch-equals-source slots.
- `742` non-fatal glossary-drift warnings on human overrides; `228` prior-glossary patches are only included via `--allow-prior-glossary`.
- Expect some translation imperfections until in-game review and community feedback are completed.

### License & Compliance
- **Tooling & Documentation:** MIT License ([LICENSE](LICENSE)).
- **Indonesian Translation Text & Mod `.archive` Releases:** **All Rights Reserved (Free Non-Commercial Fan Release)** in accordance with the CD PROJEKT RED Fan Content Guidelines (100% free, no paywalls, voluntary support only).

## [0.7.2-beta] - 2026-12-10 (Pre-release)

### Scope & Coverage
- **Build ID:** `asm_aa88cac1` (split Base + Phantom Liberty archive mode).
- **Translated Content:** UI (core menus, settings, HUD, tutorials, RPG stats, Character Creation fixes) and Main Quest Base (OnScreen Journal/Objectives + Subtitles).
- **Statistics:** `30,624` verified text-field edits across `325` files (`324` Base + `1` EP1), covering ~16.7% of `183,899` total non-empty text slots (`29,717` unique entries).
- **Changes since `0.7.1-beta`:** `+322` edits; keep-English glossary `allowedVariants` are now honored; the last `3` stale-glossary slots were resolved (two `6th Street` corrections and one generic `Animals` false positive); the review queue now contains `1,136` decided items with `0` pending.

### Release Assets & SHA-256 Checksums
| File | Size | SHA-256 |
| :--- | ---: | :--- |
| `CyberpunkID_Base.archive` | `2,875,392` bytes | `CB9A7D857FF808068D828E7B7338AE57AAA79C0AF891EBB95B15D9D934116547` |
| `CyberpunkID_EP1.archive` | `12,288` bytes | `983131EAEC9C0537F47A19E39294E38C0F08F2C07C57A5F997B6DECAA2A10E88` |

### Verification
- **Automated Round-Trip (`WolvenKit.CLI`):** `325/325` files and `30,624/30,624` edits verified via `per_file_direct` (`0` conflicts, `0` unexpected diffs, `0` stale glossary candidates).
- **Launch Smoke Test:** The game was launched to the main menu without a crash.
- **In-Game Translation Review:** **Not yet performed.** Translation quality, dialogue context, and terminology consistency inside actual gameplay have not been manually verified.

### Known Limitations
- Untranslated categories (Side Quests, Minor Quests, Open World, Broadcast/Media, and Phantom Liberty dialogue) fall back cleanly to English without crashing.
- Translation checking in this release is technical only (pipeline QA, Tier-1 structural gate, automated round-trip, and checksum verification).

### License & Compliance
- **Tooling & Documentation:** MIT License ([LICENSE](LICENSE)).
- **Indonesian Translation Text & Mod `.archive` Releases:** **All Rights Reserved (Free Non-Commercial Fan Release)** in accordance with the CD PROJEKT RED Fan Content Guidelines (100% free, no paywalls, voluntary support only).

## [0.7.1-beta] - 2026-12-05 (Pre-release)

### Scope & Coverage
- **Build ID:** `asm_31f8b652` (split Base + Phantom Liberty archive mode).
- **Translated Content:** UI (core menus, settings, HUD, tutorials, RPG stats, Character Creation fixes) and Main Quest Base (OnScreen Journal/Objectives + Subtitles).
- **Statistics:** `30,302` verified text-field edits across `325` files (`324` Base + `1` EP1), covering ~16.5% of `183,899` total non-empty text slots (`29,419` unique entries).
- **Pipeline & Quality Highlights:**
  - Dual-variant (`femaleVariant`/`maleVariant`) alignment, Tier-1 Hard Gate v2 markup validation (`<Rich>`, `<Input>`, `<Image>`, `<kiroshi>`, `<mothertongue>`, `{placeholder}`), and DNT Hard Guard (`seed-0.3.0`).
  - Character Creation UI gap fixes and `ASCII_TERMINAL_ANIMATION_DNT` guard.

### Release Assets & SHA-256 Checksums
| File | Size | SHA-256 |
| :--- | ---: | :--- |
| `CyberpunkID_Base.archive` | `2,875,392` bytes | `6C11830C47966D0FD312A787306EBBF71876C67259ABE124551205845D4905BF` |
| `CyberpunkID_EP1.archive` | `12,288` bytes | `7F82B733403A02B2AB13FCBF90363F3645AACCE4BBD94D937F9EB395FAC78F69` |

### Verification
- **Automated Round-Trip (`WolvenKit.CLI`):** `325/325` files and `30,302/30,302` edits verified via `per_file_direct` (`0` conflicts, `0` unexpected diffs).
- **In-Game Runtime Check:** Author-reported manual testing on *Cyberpunk 2077* v2.5; no screenshot, log, or other artifact is stored in the repository, so the claim is not independently reproducible.

### Known Limitations
- Untranslated categories (Side Quests, Minor Quests, Open World, Broadcast/Media, and Phantom Liberty dialogue) fall back cleanly to English without crashing.
- `4,397` slots remain held in the human review queue (`excluded_status_needs_human_review`) and are not included in this build.

### License & Compliance
- **Tooling & Documentation:** MIT License ([LICENSE](LICENSE)).
- **Indonesian Translation Text & Mod `.archive` Releases:** **All Rights Reserved (Free Non-Commercial Fan Release)** in accordance with the CD PROJEKT RED Fan Content Guidelines (100% free, no paywalls, voluntary support only).
