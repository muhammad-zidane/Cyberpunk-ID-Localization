# Roadmap Versi Rilis — Cyberpunk 2077 Indonesian Localization (`id-ID`)

Dokumen ini memetakan rencana rilis mod lokalisasi Bahasa Indonesia secara bertahap dari versi *Pre-release* (`v0.7.x-beta`) hingga rilis penuh **Base Game (`v1.0.0`)** dan ekspansi **Phantom Liberty (`v2.0.0`)**. Rilis konten penuh beta **`v1.0.0-beta`** (Base + Phantom Liberty) telah dipublikasikan pada 2026-12-30 dengan verifikasi teknis (belum uji *in-game*).

> **Catatan Angka & Cakupan:** Total aset teks aktif di *Cyberpunk 2077* (v2.5 + Phantom Liberty) terdiri atas **179.140 entri unik** (**183.899 slot teks non-kosong**; `141.511` entri Base + `37.629` entri `ep1`). Seluruh nama shard (`base__*`, `ep1__*`) dan kode quest (`sq*`, `mq*`, `q301`–`q307`) mengacu langsung pada inventaris aktual pipeline.

---

## Konvensi Penomoran Versi

- **`v0.x.y-beta` (Pre-release Base Game):** Rilis bertahap untuk konten *Base Game*. Konten di luar cakupan otomatis tampil dalam Bahasa Inggris tanpa *crash*.
- **`v1.0.0-beta` (Full Content Beta — Base Game + Phantom Liberty):** Seluruh kategori teks aktif Base Game dan Phantom Liberty telah diproses dan dirilis dengan verifikasi teknis; **belum diuji *in-game***.
- **`v1.0.0` (Full Release — Base Game):** Seluruh konten utama *Base Game* (UI, Main Quest, Side/Minor Quest, Open World, Items, Codex/Shards) selesai diterjemahkan dan teruji *in-game*.
- **`v2.0.0-beta.x` → `v2.0.0` (Complete Edition — Base Game + Phantom Liberty):** Penambahan seluruh konten ekspansi *Phantom Liberty* (`ep1`) hingga rilis penuh lengkap.

---

## Ringkasan Roadmap (`v0.7` – `v2.0`)

| Versi | Fokus Utama | Cakupan Pipeline / Kode Quest | Status |
| :--- | :--- | :--- | :---: |
| **`v0.7.1-beta`** | UI Inti/Ekstra & Main Quest Base | `UI Core/Extra`, `Character Creation`, `Main Quest OnScreen` + `Subtitles` (`30.302` edit / `325` file) | **Selesai & Rilis** |
| **`v0.7.2-beta`** | Perbaikan Bug UI/Main Quest & Review `P0`/`P1` | Review antrean kritis `v0.7.1-beta`, perbaikan glossary, dan `30.624` edit / `325` file | **Selesai & Rilis** |
| **`v0.8.x-beta`** | **Side Quests (`sq*`) & Minor Quests (`mq*`) Base** | `base__quest_side.jsonl` (`13.443` entri) + `base__quest_minor.jsonl` (`9.190` entri) | Tercakup dalam `v1.0.0-beta` |
| **`v0.9.x-beta`** | **Items, Gameplay Systems, Open World, Voicesets, & Media Base** | `items_equipment`, `gameplay_systems`, `open_world_*`, `dialogue_voiceset`, `media_broadcast`, `story_quest_lore` | Tercakup dalam `v1.0.0-beta` |
| **`v1.0.0-beta`** | **Full Content Beta (Base + Phantom Liberty)** | Seluruh kategori teks aktif Base + `ep1` diproses (`155.009` edit / `3.733` file; `0` pending review) | **Selesai & Rilis (2026-12-30)** |
| **`v1.0.0`** | **Full Release Base Game** | Seluruh kategori Base Game tuntas, `0` antrean `P0`/`P1` kritis, uji *in-game* lintas area | Target Stabil (setelah uji *in-game*) |
| **`v2.0.0-beta.x`** | **Ekspansi Phantom Liberty (`ep1`)** | `ep1__onscreen_active`, `ep1__quest_main` (`q301`–`q307`), `ep1__quest_minor` (`mq300`–`mq306`), `ep1__quest_ep1_overlay`, Dogtown Open World | Tercakup dalam `v1.0.0-beta` |
| **`v2.0.0`** | **Complete Edition (Base + Phantom Liberty)** | Seluruh Base Game + `ep1` tuntas dan terverifikasi *in-game* | Target Akhir |

---

## Rincian Setiap Versi & Sub-Versi

### 1. Seri `v0.7.x-beta` — UI & Main Quest Base

- **`v0.7.1-beta` *(Rilis Perdana — 2026-12-05)***
  - **Cakupan:** Menu utama, pengaturan, HUD, tutorial, atribut RPG, perbaikan *Character Creation*, `Main Quest OnScreen` (`100%`), dan subtitle Main Quest Base (`30.302` edit di `325` file: `324` Base + `1` EP1; ~16,5% total slot).
  - **Rilis:** [v0.7.1-beta Pre-release](https://github.com/muhammad-zidane/Cyberpunk-ID-Localization/releases/tag/v0.7.1-beta) (`CyberpunkID_Base.archive`, `CyberpunkID_EP1.archive`, `SHA256SUMS.txt`).
- **`v0.7.2-beta` *(Rilis Pemeliharaan — 2026-12-10)***
  - **Fokus:** Membersihkan antrean review pra-rilis, menerapkan `allowedVariants` glossary, dan menyelesaikan 3 slot stale-glossary. Build `asm_aa88cac1` (v7.4) mencatat `30.624` edit di `325` file (`324` Base + `1` EP1) dengan `0` konflik dan `0` kandidat stale.
  - **Rilis:** [v0.7.2-beta Pre-release](https://github.com/muhammad-zidane/Cyberpunk-ID-Localization/releases/tag/v0.7.2-beta) (`CyberpunkID_Base.archive`, `CyberpunkID_EP1.archive`, `SHA256SUMS.txt`).

---

### 2. `v1.0.0-beta` — Full Content Beta (Base + Phantom Liberty) — 2026-12-30

- **Fokus:** Rilis beta konten penuh setelah terjemahan otomatis full game (2026-12-19), review P1/P2/P3 tuntas (`0` pending), dan perbaikan blocker glossary DNT.
- **Build:** `asm_e321e6cd` (split Base + Phantom Liberty, `--allow-prior-glossary`), `155.009` edit di `3.733` file (`3.055` Base + `678` EP1), `0` konflik, `742` peringatan non-fatal `HUMAN_OVERRIDE_GLOSSARY_DRIFT`, round-trip `3.733/3.733` file dan `155.009/155.009` edit.
- **Cakupan:** seluruh kategori teks aktif Base Game + `ep1` (UI/onscreen, Main/Side/Minor Quest, Quest Overlay, Open World, Items/Equipment, Gameplay Systems, Story/Lore/Codex/Shards, Media/Broadcast, Voicesets, Unknown). `183.899/183.899` slot non-kosong selesai: `155.009` edit terjemahan, `3.312` *keep-English* manusia, `5.827` DNT *no-op*, `19.751` patch sama dengan source.
- **Verifikasi:** teknis (Tier-1 Hard Gate, glossary/DNT, round-trip, checksum). **Belum diuji *in-game*.**
- **Rilis:** [v1.0.0-beta](https://github.com/muhammad-zidane/Cyberpunk-ID-Localization/releases/tag/v1.0.0-beta) (`CyberpunkID_Base.archive`, `CyberpunkID_EP1.archive`, `SHA256SUMS.txt`).
  - `CyberpunkID_Base.archive` — 6.348.800 byte — SHA-256 `607F80DEF300AE8C2724A1383B907C9ACD7A8B410A31302C2AFC6D9143F5514F`
  - `CyberpunkID_EP1.archive` — 1.826.816 byte — SHA-256 `6A974C2B95C30B4EFD74AAC794E2957326626D9125ED1A1E337F864BAF234451`

---

### 3. Seri `v0.8.x-beta` — Side Quests & Minor Quests (Base Game) *(Tercakup dalam `v1.0.0-beta`)*

Target shard utama: `base__quest_side.jsonl` (`13.443` entri di `17` kluster `sq*`) dan `base__quest_minor.jsonl` (`9.190` entri `mq*`), beserta teks *OnScreen Journal/Objectives* terkait di `base__onscreen_active.jsonl`.

- **`v0.8.1-beta` — Side Quest Utama: Panam, Judy, & Jackie (`4.272` entri)**
  - **Fokus Pemain:** Alur cerita sampingan utama bersama Panam Palmer / Aldecaldos, Judy Alvarez, dan penghormatan terakhir Jackie Welles.
  - **Kode Teknis:** `sq004` (`653`), `sq027` (`1.154`), `sq026` (`1.158`), `sq030` (`766`), `sq018` (`541`) + OnScreen terkait.
- **`v0.8.2-beta` — Side Quest Utama: Johnny, Rogue, & Kerry (`3.885` entri)**
  - **Fokus Pemain:** Alur cerita masa lalu Johnny Silverhand, Rogue Amendiares, dan reuni band Samurai bersama Kerry Eurodyne.
  - **Kode Teknis:** `sq011` (`1.159`), `sq017` (`873`), `sq028` (`242`), `sq031` (`993`), `sq032` (`618`) + OnScreen terkait.
- **`v0.8.3-beta` — Side Quest Utama: River, Peralez, Claire, Delamain, & Joshua (`5.286` entri)**
  - **Fokus Pemain:** Investigasi River Ward, konspirasi keluarga Peralez, balapan jalanan Claire, krisis taksi Delamain, serta *questline* Sinnerman / lainnya.
  - **Kode Teknis:** `sq006` (`653`), `sq012` (`941`), `sq021` (`888`), `sq029` (`696`), `sq023` (`902`), `sq024` (`749`), `sq025` (`457`) + penuntasan OnScreen Side Quest.
- **`v0.8.4-beta` — Minor Quests Base (`9.190` entri)**
  - **Fokus Pemain:** Seluruh misi sampingan pendek di Night City (Cyberpsycho, tarot, tinju *Beat on the Brat*, *skippy*, dll.).
  - **Kode Teknis:** `base__quest_minor.jsonl` (`mq*`) + OnScreen Minor Quest terkait.

---

### 4. Seri `v0.9.x-beta` — Items, Gameplay Systems, Open World, Voicesets, & Media (Base Game) *(Tercakup dalam `v1.0.0-beta`)*

Target: melengkapi seluruh antarmuka perlengkapan, kontrak *Fixer*, aktivitas jalanan, percakapan NPC, siaran radio/TV, dan arsip teks *Lore*.

- **`v0.9.1-beta` — Items, Equipment, Cyberware, Perks, & Gameplay Systems**
  - **Fokus Pemain:** Deskripsi senjata, pakaian, *cyberware*, *quickhack*, *crafting*, *perk*, dan pesan sistem gameplay.
  - **Kode Teknis:** `base__onscreen_active.jsonl` kategori `items_equipment` (`4.668` entri non-kosong), sisa `gameplay_systems`, dan `media_ui`.
- **`v0.9.2-beta` — Open World: Fixer Gigs, NCPD Activities, & Vendors**
  - **Fokus Pemain:** Seluruh kontrak *Fixer* (`sts_*`), aktivitas polisi/NCPD, serta dialog pedagang, *ripperdoc*, dan *bartender*.
  - **Kode Teknis:** `base__open_world_gig.jsonl`, `base__open_world_activity.jsonl`, dan `base__open_world_vendor.jsonl`.
- **`v0.9.3-beta` — Open World: Street Scenes & Ambient Voicesets**
  - **Fokus Pemain:** Percakapan acak warga Night City, reaksi pertempuran geng/polisi, dan adegan jalanan dinamis.
  - **Kode Teknis:** `base__open_world_scene.jsonl` dan `base__dialogue_voiceset.jsonl`.
- **`v0.9.4-beta` — Shards, Codex, Lore, Media/Broadcast, & Unkeyed Cleanup**
  - **Fokus Pemain:** Seluruh *shard* bacaan, entri Codex, berita TV/radio Night City, dan pembersihan entri OnScreen tanpa `secondaryKey`.
  - **Kode Teknis:** sisa `story_quest_lore`, `base__media_broadcast.jsonl`, `needs_review_unkeyed`, dan `base__unknown.jsonl`.

---

### 5. `v1.0.0` — Full Release (Base Game)

- **Kriteria Kelulusan:**
  - Seluruh kategori Base Game (`v0.7` – `v0.9`) telah diproses dan masuk ke `CyberpunkID_Base.archive`.
  - Antrean *human review* kritis (`P0_BLOCKED` dan `P1_INSUFFICIENT_CONTEXT` prioritas tinggi) beres.
  - Konsistensi istilah antar-komponen sesuai [LOCALIZATION_STYLE_GUIDE.md](../LOCALIZATION_STYLE_GUIDE.md) dan `seed-glossary.json`.
  - Teruji *in-game* lintas area utama (Prolog Nomad/Corpo/Streetkid, Main Quest, Side Quests, Open World, Inventory/Codex).
  - Rilis GitHub dipublikasikan sebagai **Release Stabil** *(tanpa label Pre-release)*.

---

### 6. Seri `v2.0.0-beta.x` & `v2.0.0` — Ekspansi Phantom Liberty (`ep1`) / Complete Edition *(konten tercakup dalam `v1.0.0-beta`)*

Target shard `ep1__*` (`37.629` entri aktif di `715` file konten aktif EP1).

- **`v2.0.0-beta.1` — UI, Relic Perks, Items EP1 & Main Quest Phantom Liberty (`13.817` entri Main Quest)**
  - **Fokus Pemain:** Antarmuka baru Phantom Liberty, pohon kemampuan *Relic*, item/senjata Dogtown, dan seluruh alur cerita utama bersama Songbird, Solomon Reed, dan Rosalind Myers.
  - **Kode Teknis:** `ep1__onscreen_active.jsonl` + `ep1__quest_main.jsonl` (`q301`–`q307`).
- **`v2.0.0-beta.2` — Minor Quests & Quest Overlay EP1 (`6.110` entri)**
  - **Fokus Pemain:** Misi sampingan Dogtown dan dialog/teks tambahan (*overlay*) yang terhubung ke quest utama.
  - **Kode Teknis:** `ep1__quest_minor.jsonl` (`mq300`–`mq306`: `2.179` entri) + `ep1__quest_ep1_overlay.jsonl` (`3.931` entri).
- **`v2.0.0-beta.3` — Dogtown Open World, Gigs, Vendors, Voicesets, & Broadcast EP1**
  - **Fokus Pemain:** Kontrak *Mr. Hands*, airdrop, pedagang Pasar Hitam Dogtown, percakapan warga/Barghest, dan siaran media EP1.
  - **Kode Teknis:** `ep1__open_world_gig.jsonl`, `ep1__open_world_scene.jsonl`, `ep1__open_world_activity.jsonl`, `ep1__open_world_vendor.jsonl`, `ep1__dialogue_voiceset.jsonl`, `ep1__media_broadcast.jsonl`, `ep1__unknown.jsonl`.
- **`v2.0.0` — Complete Edition (Base Game + Phantom Liberty)**
  - **Kriteria Kelulusan:** Seluruh Base Game dan *Phantom Liberty* tuntas, audit QA menyeluruh, `0` konflik *assembly*, dan verifikasi *in-game* di Night City maupun Dogtown.

---

## Standar Kelulusan Setiap Rilis (*Definition of Done*)

Setiap versi (`v0.x.y-beta`, `v1.0.0`, maupun `v2.0.0`) hanya boleh dipublikasikan jika memenuhi seluruh syarat berikut:

1. Lolos **Tier-1 Hard Gate v2** dan **DNT Hard Guard** (tag `<Rich>`, `<Input>`, `<kiroshi>`, `<mothertongue>`, `{placeholder}`, dan varian gender utuh).
2. `npm run assemble:plan` dan `npm run assemble:build` menghasilkan **`0` konflik** dan lulus verifikasi *round-trip* `WolvenKit.CLI`.
3. Terpasang dan diuji langsung secara manual di dalam game (*non-destructive* melalui `<GAME_ROOT>\archive\pc\mod\`).
4. [CHANGELOG.md](../../CHANGELOG.md) diperbarui dan aset rilis dilengkapi `SHA256SUMS.txt` otomatis via GitHub Actions.
