# Changelog

All notable releases of **Cyberpunk 2077 Indonesian Localization (`id-ID`)** are documented in this file.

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
