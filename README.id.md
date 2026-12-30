# Lokalisasi Bahasa Indonesia Cyberpunk 2077

> **Bahasa:** [English](README.md) | **Bahasa Indonesia**

Pipeline lokalisasi non-destruktif yang mengutamakan verifikasi untuk **Cyberpunk 2077 (v2.5 + Phantom Liberty)** dengan target terjemahan Bahasa Indonesia (`id-ID`) melalui `archive/pc/mod/`.

> **Status Proyek:** Pipeline produksi lokal aktif. Repositori ini berisi *tooling* lengkap (ekstraksi PoC, inventaris & pengayaan konteks, orkestrator terjemahan yang dapat dilanjutkan, Translation Memory, antrean *human review*, *prompt caching* / Batch API / benchmark opt-in, serta *archive assembler*). Build terbaru (**v7.5**, `asm_e321e6cd`) mencakup **seluruh kategori teks game** untuk Base Game dan Phantom Liberty (UI, Main Quest, Side/Minor Quest, Open World, Item/Equipment, Codex/Shard, Media/Broadcast, Voiceset) dengan `155.009` slot teks terjemahan.

> **Build Rilis Terbaru (`v1.0.0-beta`):** `asm_e321e6cd` (2026-12-30) menghasilkan dua arsip terpisah (Base dan Phantom Liberty) dengan `155.009` edit teks terverifikasi di `3.733` file (`3.055` Base + `678` EP1; `0` konflik). Antrean *human review* kosong (`0` pending) dan seluruh `183.899` slot teks non-kosong telah selesai (terjemahan, *keep-English* manusia, atau DNT *no-op*). **Uji *in-game* belum dilakukan.** Arsip hasil build dan data kerja turunan game di `dist/` dan `work/` sengaja tidak di-track di Git.

---

## Disclaimer

- **Proyek Penggemar Tidak Resmi:** Proyek ini adalah inisiatif penggemar independen dan **tidak berafiliasi dengan, didukung oleh, atau terhubung dengan CD PROJEKT S.A. / CD PROJEKT RED**.
- **Wajib Memiliki Game Resmi:** Pengguna wajib memiliki salinan resmi *Cyberpunk 2077* (dan *Phantom Liberty* jika memasang `CyberpunkID_EP1.archive`).
- **Tanpa Aset Game Milik CDPR:** Repositori ini berisi **nol** arsip game (`.archive`), resource terkompilasi (`.cr2w`), dump teks game, maupun biner pihak ketiga. Seluruh ekstraksi dan *repacking* berjalan lokal terhadap instalasi game milik pengguna sendiri.
- **Kepatuhan CD PROJEKT RED Fan Content Guidelines:** Setiap rilis mod publik **100% gratis** tanpa *paywall* atau akses berbayar. Tautan donasi opsional (bila ada) bersifat dukungan sukarela semata.

---

## Cara Pasang Mod (Untuk Pemain)

- **Status Rilis:** **v1.0.0-beta** sudah tersedia di halaman [GitHub Releases](https://github.com/muhammad-zidane/Cyberpunk-ID-Localization/releases) (teks Base Game + Phantom Liberty, seluruh kategori game).
- **Syarat:** Salinan resmi *Cyberpunk 2077* v2.5 (ditambah *Phantom Liberty* jika memasang `CyberpunkID_EP1.archive`).
- **Cara Pasang:**
  1. Unduh `CyberpunkID_Base.archive` dan `CyberpunkID_EP1.archive` dari halaman [GitHub Releases](https://github.com/muhammad-zidane/Cyberpunk-ID-Localization/releases).
  2. Salin kedua file ke folder mod game:
     ```text
     <GAME_ROOT>\archive\pc\mod\
     ```
     *(Buat folder `mod` secara manual jika belum ada. Jangan pernah memasang `CyberpunkID_PoC.archive` lama. File asli game tidak pernah diubah.)*
- **Verifikasi Integritas File (Disarankan):** Sebelum menyalin file `.archive`, cocokkan hash SHA-256 file yang diunduh dengan `SHA256SUMS.txt` di halaman rilis:
  ```powershell
  Get-FileHash CyberpunkID_Base.archive, CyberpunkID_EP1.archive -Algorithm SHA256
  ```
- **Cara Uninstall:** Hapus `CyberpunkID_Base.archive` dan `CyberpunkID_EP1.archive` dari `<GAME_ROOT>\archive\pc\mod\`.

---

## Temuan Teknis Utama (`locdatamap.json`)

Pada investigasi Milestone 1 di Cyberpunk 2077 v2.5:

1. `lang_en_text.archive` bawaan berisi dua file OnScreen `62.229` entri yang identik (`onscreens.json` dan `onscreens_final.json`).
2. Pemeriksaan `base\localization\locdatamap.json` dan `ep1\localization\locdatamap.json` (`localizationPersistenceLocDataMap`) menunjukkan bahwa `onscreensPath` milik engine mengarah ke **`onscreens.json`**, bukan `onscreens_final.json`.
3. Mengarahkan override ke `base\localization\en-us\onscreens\onscreens.json` menyelesaikan penggantian teks UI tanpa memerlukan *script hook* eksternal.

---

## Prasyarat Developer

1. **Node.js** (mendukung ES Modules; diuji pada Node.js v26.x). Hanya memakai API bawaan Node.js (**nol** dependency npm eksternal).
2. **.NET Desktop Runtime** sesuai versi `WolvenKit.CLI` yang dipakai (mis. .NET 8 / 9 / 10).
3. **`WolvenKit.CLI` Portable** (diuji dengan `WolvenKit.Console` v9.1.1 dari [rilis resmi WolvenKit](https://github.com/WolvenKit/WolvenKit/releases)):
   - Ekstrak rilis portable ke `tools/wolvenkit-cli/` sehingga `tools/wolvenkit-cli/WolvenKit.CLI.exe` tersedia.
   - Folder `tools/` di-gitignore dan tidak pernah di-commit.

---

## Konfigurasi (Path Portabel)

File [config/paths.json](config/paths.json) hanya menyimpan path relatif di dalam folder game (`archive/pc/content/lang_en_text.archive`, `archive/pc/ep1/lang_en_text.archive`, `archive/pc/mod`). Atur lokasi instalasi game lokal dengan **salah satu** cara berikut:

### Opsi A — File Konfigurasi Lokal (Disarankan)
1. Salin [config/paths.example.json](config/paths.example.json) menjadi `config/paths.local.json` (gitignored):
   ```json
   {
     "gameRoot": "<PATH_TO_CYBERPUNK_2077>",
     "wolvenkitCli": "tools/wolvenkit-cli/WolvenKit.CLI.exe"
   }
   ```
2. Ganti `<PATH_TO_CYBERPUNK_2077>` dengan direktori instalasi Cyberpunk 2077 milikmu.

### Opsi B — Environment Variable
Setel `CYBERPUNK_GAME_DIR` di terminal sebelum menjalankan skrip (`CYBERPUNK_GAME_DIR` diprioritaskan di atas `config/paths.local.json`):

```powershell
$env:CYBERPUNK_GAME_DIR = "<PATH_TO_CYBERPUNK_2077>"
```

---

## Perintah yang Tersedia

Seluruh skrip didefinisikan di [package.json](package.json) dan hanya beroperasi di dalam `work/` dan `dist/` (tidak pernah mengubah file asli game):

- **Baseline & PoC:** `npm run hash:capture`, `npm run hash:verify`, `npm run check:freshness`, `npm run extract:sample`, `npm run validate:poc`, `npm run pack:poc`, `npm run verify:roundtrip`
- **Inventaris & Konteks:** `npm run inventory:extract`, `npm run inventory:build`, `npm run inventory:run`, `npm run context:hash:capture`, `npm run context:hash:verify`, `npm run context:build`
- **Terjemahan, Review, & Assembly:** `npm run translate:plan`, `npm run translate:mock`, `npm run batch:cli`, `npm run batch:monitor`, `npm run benchmark:cli`, `npm run review:queue`, `npm run assemble:plan`, `npm run assemble:build`
- **Pipeline Lokal (Hy-MT3):** `npm run pilot:local` (pilot antrean review dengan Ollama lokal) dan `npm run sanitize:local` (perbaikan struktur tag tanpa memanggil model).
- **Pengujian Otomatis:** `npm test` (menjalankan unit test terisolasi berbasis *fixture* sintetis tanpa menyentuh arsip game asli).

*(Lihat daftar lengkap deskripsi tiap perintah di [README.md](README.md#available-scripts).)*

### Cache State & Freshness (Optimasi I/O Disk)

Chain terjemahan menjalankan proses Node baru untuk setiap chunk. Agar tidak membaca ulang seluruh ledger append-only atau menghitung ulang SHA-256 arsip game multi-GB di setiap chunk:

- File state append-only (TM ledger, checkpoints, review queue/decisions, quota ledger, audit log, patch shards) memiliki sidecar gzip gitignored `<file>.jsonl.cache.gz` berisi state turunan + byte offset terverifikasi; saat start hanya baris tail yang baru ditambahkan yang dibaca, dengan fallback fail-closed ke full scan bila sidecar hilang/tidak cocok. File JSONL tetap menjadi sumber kebenaran; menghapus sidecar hanya memicu rebuild.
- Pengecekan freshness menyimpan cache digest SHA-256 arsip yang sudah terverifikasi di `work/reports/archive-hash-cache.json` dengan kunci path + ukuran + `mtimeMs` dan timestamp `verifiedAt`. Perubahan ukuran/mtime memaksa hash ulang dan tetap terdeteksi `stale`. Paksa rehash penuh dengan `--rehash` (mis. `npm run context:hash:verify -- --rehash`) atau `FORCE_FULL_HASH_VERIFY=1`; cache yang lebih tua dari `HASH_CACHE_MAX_AGE_DAYS` (default `7`) hari akan mengeluarkan peringatan. Hapus `work/reports/archive-hash-cache.json` untuk memaksa rebuild. Lihat [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#12-incremental-state--freshness-caches-disk-io-optimization).

---

## Status Verifikasi (Otomatis vs. *In-Game*)

### Verifikasi Pipeline Otomatis (Lulus)
- **Build v7.5 (`asm_e321e6cd`, 2026-12-30):** `3.733/3.733` file output lulus cek *round-trip* `per_file_direct` (`155.009/155.009` edit cocok, `0` konflik, `0` diff tak terduga; `742` peringatan non-fatal `HUMAN_OVERRIDE_GLOSSARY_DRIFT`; DNT hard guard memblokir `9` entri / `9` slot).
- **Antrean Human Review:** `0` pending; `21.082` keputusan tercatat di `decisions.jsonl` (latest-wins). Seluruh `183.899` slot teks non-kosong telah selesai: `155.009` edit terjemahan, `3.312` *keep-English* manusia, `5.827` DNT *no-op*, `19.751` patch sama dengan source (onomatopoeia/nama diri/verbatim).
- **Build v7.4 (`asm_aa88cac1`, 2026-12-09):** `325/325` file output lulus cek *round-trip* `per_file_direct` (`30.624/30.624` edit cocok, `0` konflik, `0` kandidat *stale glossary*, `0` diff tak terduga).
- **Build v7.1 (`asm_31f8b652`, 2026-12-05):** `325/325` file output lulus cek *round-trip* `per_file_direct` (`30.302/30.302` edit cocok, `0` konflik, `0` diff tak terduga).
- **Jaminan Non-Destruktif:** Hash SHA-256 `lang_en_text.archive` sumber terverifikasi identik sebelum dan sesudah pipeline berjalan.

### Verifikasi Runtime *In-Game*
- **Uji In-Game Dilaporkan Penulis (Cyberpunk 2077 v2.5 — Build v7.1 / `v0.7.1-beta`):** Penulis melaporkan pengujian *in-game* manual pada Build v7.1 (UI, *Character Creation*, dan Main Quest Base). Tidak ada screenshot, log, atau artefak lain di repositori, sehingga klaim ini **belum dapat diverifikasi independen**; kategori yang belum diterjemahkan (Side Quest, Open World, dan dialog Phantom Liberty) dilaporkan kembali ke Bahasa Inggris tanpa *crash*.
- **Belum Diuji *In-Game* (Cyberpunk 2077 v2.5 — Build v7.5 / `v1.0.0-beta`):** Build telah lulus verifikasi otomatis (QA pipeline, Tier-1 gate, pemeriksaan glossary/DNT, *round-trip* `per_file_direct`, dan checksum) tetapi **belum** dipasang dan diuji di dalam game. **Kualitas terjemahan, konteks dialog, dan konsistensi istilah di dalam gameplay belum ditinjau secara manual**; rilis ini berstatus beta teknis.
- **Hanya Uji Peluncuran (Cyberpunk 2077 v2.5 — Build v7.4 / `v0.7.2-beta`):** Game berhasil dijalankan sampai menu utama tanpa *crash*. **Kualitas terjemahan, konteks dialog, dan konsistensi istilah di dalam gameplay belum ditinjau secara manual**; verifikasi rilis ini bersifat teknis (QA pipeline, Tier-1 gate, *round-trip*, dan checksum).

---

## Dokumentasi

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Arsitektur pipeline RDAR/CR2W, temuan `locdatamap.json`, resolusi konfigurasi portabel, dan desain verifikasi *round-trip* 3-tier.
- [docs/WORKFLOW.md](docs/WORKFLOW.md) — Alur kerja 6 tahap berbasis persetujuan (*approval-first*).
- [docs/LOCALIZATION_STYLE_GUIDE.md](docs/LOCALIZATION_STYLE_GUIDE.md) — Pedoman register bahasa, nada, terminologi, dan aturan format lokalisasi Bahasa Indonesia.
- [docs/Rencana versi/VERSION_ROADMAP.md](docs/Rencana%20versi/VERSION_ROADMAP.md) — Roadmap rilis per versi (`v0.7` hingga `v1.0.0-beta` / `v2.0.0` Phantom Liberty).
- [docs/panduan/ADAPTIVE_REVIEW_EXPORT.md](docs/panduan/ADAPTIVE_REVIEW_EXPORT.md) — Ekspor review adaptif berdasarkan tier panjang item dan budget karakter.
- [CHANGELOG.md](CHANGELOG.md) — Riwayat rilis, cakupan terjemahan, batasan yang diketahui, dan checksum SHA-256 resmi.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Aturan kontribusi, larangan aset game, aturan format, dan pemeriksaan wajib.
- [SKILL.md](.agents/skills/cyberpunk-localization-workflow/SKILL.md) — Spesifikasi *workflow* proyek untuk eksekusi terkontrol.

---

## Lisensi

Kode program, skrip, templat konfigurasi, dan dokumentasi asli di repositori ini dilisensikan di bawah **MIT License** — lihat [LICENSE](LICENSE) untuk cakupan lengkap dan pemberitahuan pihak ketiga.

- **Aset Pihak Ketiga:** File game Cyberpunk 2077, teks asli, dan merek dagang tetap menjadi milik CD PROJEKT S.A.
- **Konten Terjemahan & Rilis Mod:** Aset teks terjemahan Bahasa Indonesia dan rilis mod `.archive` yang didistribusikan berstatus **All Rights Reserved (Free Non-Commercial Fan Release)**. Pemain bebas mengunduh dan memakainya secara gratis untuk penggunaan pribadi; *reupload*, *mirror*, distribusi ulang, atau mempublikasikan versi modifikasi tanpa izin tertulis tidak diperkenankan.
