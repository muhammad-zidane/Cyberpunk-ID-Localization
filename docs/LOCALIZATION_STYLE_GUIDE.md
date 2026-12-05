# Pedoman Gaya Lokalisasi Bahasa Indonesia — Cyberpunk 2077

Dokumen ini menjadi acuan operasional bagi Prompt Compiler (Subfase 5A+) dan peninjau manusia (*human reviewer*).

## 1. Prinsip Inti
1. **Makna & Maksud di Atas Terjemahan Harfiah:** Utamakan maksud komunikatif dan efek emosional dibanding terjemahan kata-per-kata.
2. **Jangan Mengarang Konteks:** Jika `contextConfidence` terbatas (`ambiguous`, `insufficient_context`, `inferred_vo_only`), isi `uncertaintyReason` agar ditinjau manusia daripada menebak.
3. **Hormati Varian Gender:** Entri dengan `femaleVariant` dan `maleVariant` harus selaras sebagai satu pasangan utuh (perhatikan sapaan, julukan, atau rujukan gender).

## 2. Register Bahasa
- **UI, Menu, Tutorial, Stat, & Sistem (`uiRegister`):**
  - Gunakan Bahasa Indonesia baku, ringkas, konsisten, dan langsung terbaca di layar.
  - Contoh pola: `Save Game` → `Simpan Permainan`, `Settings` → `Pengaturan`, `Street Cred` → `Reputasi Jalanan`.
- **Dialog & Narasi Karakter (`dialogueRegister`):**
  - Gunakan Bahasa Indonesia lisan yang natural, tidak kaku, dan adaptif terhadap penutur, lawan bicara, serta situasi (*situationalRegisters*).
  - Jangan memaksakan satu pola kata ganti (`aku/kamu` atau `gue/lo`) secara seragam ke seluruh karakter:
    - Jalanan/sahabat akrab: cenderung santai (`gue/lo`, `aku/kamu` kasual tergantung karakter).
    - Korporat/pejabat/Takemura/Myers: cenderung lebih terstruktur dan menjaga jarak (`saya/Anda` atau formal-pragmatis).
  - Pertahankan intensitas **profanity, humor, sarkasme, dan emosi** sesuai karakter aslinya (jangan diperhalus secara berlebihan).

## 3. Kebijakan Istilah Khas & DNT
- **Pertahankan Bahasa Inggris (`keep_english`):** `Night City`, `Dogtown`, `Cyberware`, `Netrunner`, `Fixer`, `Ripperdoc`, `Relic`, `Braindance`, `Quickhack`, `Cyberdeck`, `ICE`, `Blackwall`, `Cyberpsycho`, `Afterlife`, `Shards`, `RAM`, nama korporasi/organisasi (`Arasaka`, `Militech`, `Kang Tao`, `NetWatch`, `Trauma Team`, `MaxTac`, `NCPD`, `BARGHEST`, `FIA`, `NUSA`), serta nama geng & faksi Nomad (`Animals`, `Tyger Claws`, `Maelstrom`, `Valentinos`, `6th Street`, `Voodoo Boys`, `The Mox`, `Scavengers`, `Wraiths`, `Raffen Shiv`, `Aldecaldos` — jangan diterjemahkan harfiah seperti `Animals` → `Hewan-hewan`).
- **Kontekstual (`context_dependent`):** `choom`, `eddies`, `chrome`, `corpo`, `flatline` dipertahankan bila menyatu alami dalam dialog jalanan Night City.
- **Hard Guard DNT (Rank 0):**
  - `LEGAL_EULA_DNT` (`UI-EULA-EULAFullText` / entry `97053`): tetap Bahasa Inggris (*Legal Policy*).
  - `RAW_DEBUG_JSON_DNT` (`toolsprvSingleElementClipboardHolder`): tetap apa adanya.
  - `CREDITS_PERSON_OR_CREW_DNT` (`UI-Credits`, nama kru/individu): tetap Bahasa Inggris.
  - `CHICKEN_TEST_FILE_DNT` (file-level): berlaku untuk file subtitle `*chicken_test*.json` / `*chickentest*.json` **hanya jika** fail-closed seluruh `sceneContext` valid (`selectedScenePath` terisi dan termasuk dalam `candidateScenes` yang tidak kosong, semua kandidat merujuk scene `chicken_test`/`chickentest`, jika `multiSceneShared: true` terdapat >= 2 scene terverifikasi yang berbeda) dan tidak memiliki path audio `.wem` valid di `voiceoverContext.chunkRecords`. **Dilarang** memakai pola umum `*_test.json` atau `*_setup.json` (karena `sq030_05_lake_test.json` adalah dialog gameplay asli).
  - `DEBUG_PREFIX_ENTRY_DNT` (entry-level): berlaku **per slot/entri** untuk teks berawalan `[db_db]` yang tidak memiliki path audio `.wem` valid di `voiceoverContext.chunkRecords` (bukan per file, agar 25 file gameplay campuran dan varian asimetris dual-variant tetap mempertahankan slot non-DNT yang valid).
  - **Pengecualian & Penundaan Wajib:**
    - `inspectWemAudioEvidence` membedakan Tier A (`wem_path_and_duration`: path `.wem` valid + durasi numerik finite positif non-konflik), Tier B (`wem_path_only`: path `.wem` valid tanpa data durasi), `voiceovermap_without_wem` (bukan bukti WEM), dan `none`. Path `.wem` dengan basename kosong, whitespace-only, atau hanya titik ditolak.
    - `15` entri ber-WEM pada `base\localization\en-us\subtitles\quest\mq062\mq062_15_escape_exit_cellblock.json` (`[pl_pl][db_db][PL][db_db]...`) dilindungi dari DNT dan secara eksplisit masuk tinjauan manusia `P1_INSUFFICIENT_CONTEXT` (+ `DEBUG_TAG_REQUIRES_HUMAN_REVIEW`), tidak bergantung pada `contextConfidence`.
    - `4` file K4 (`mq000_02_decorations.json`, `rey_101_bouncer.json`, `rey_101_phone_call.json`, `wat_kab_102_car_interaction_001.json`, dinormalisasi terhadap variasi slash, leading slash, maupun prefix archive) ditunda dari DNT otomatis, diperhitungkan dalam estimasi review `P2_HIGH_VISIBILITY`, dan diarahkan ke tinjauan manusia (`DEBUG_TAG_REQUIRES_HUMAN_REVIEW`).

## 4. Aturan Perlindungan Struktur & Markup (Tier 1 Hard Gate v2)
1. `<Rich ...>` dan penutup `</>` atau `</Rich>`: pertahankan persis sesuai urutan dan atribut aslinya.
2. `<Input ...>` dan `<Image ...>`: pertahankan **100% verbatim** (jangan menerjemahkan nama aksi atau ID ikon).
3. `<kiroshi l="..." o="..." t="..." b="..." a="..."/>`:
   - `l` dan `o` wajib **100% verbatim**.
   - Terjemahkan hanya `t` (teks terjemahan) serta `b`/`a` (fragmen sebelum/sesudah) dengan tetap menjaga tanda kutip valid.
4. `<mothertongue l="..." m="..." b="..." a="..."/>`:
   - `l` dan `m` wajib **100% verbatim**.
   - Terjemahkan hanya `b` dan `a`.
5. Placeholder `{int_0}`, `{COST,number,integer}`, `[stage cue]`, serta jumlah baris baru (`\n`): wajib identik dengan teks sumber.
