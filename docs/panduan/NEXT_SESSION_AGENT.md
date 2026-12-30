# Panduan Sesi Agent Berikutnya

Baca dokumen ini sebelum melakukan apa pun di proyek Cyberpunk-ID-Localization.
Dokumen ini merangkum kondisi terakhir, aturan wajib, dan langkah lanjutan.
Untuk detail teknis runner/wrapper, lihat `docs/panduan/RUNNER_WRAPPER_GUIDE.md`.

> Dokumen operasional. Tidak memuat API key, path pribadi, isi dialog, atau aset game.

## 1. Status Proyek (per 2026-12-30)

- **Mode kerja:** TRANSLATION-FIRST. Review ditunda, bukan dibatalkan.
- **Terjemahan otomatis full game:** **selesai** 2026-12-19 (Phase B `needs_review_unkeyed` + 12 scope chain; seluruh 18 kategori, Base + EP1, 0 paket tersisa). Seluruh `183.899` slot teks non-kosong telah diproses.
- **Review P0–P3:** **0 pending** (`decisions.jsonl` `21.082` baris; seluruh item P1/P2/P3 dan blocker glossary telah diputuskan).
- **Build archive aktif:** `asm_e321e6cd` (`v1.0.0-beta`, rilis 2026-12-30) — `155.009` edit di `3.733` file (`3.055` Base + `678` EP1), `0` konflik, round-trip `3.733/3.733` file / `155.009/155.009` edit lulus, `742` peringatan non-fatal `HUMAN_OVERRIDE_GLOSSARY_DRIFT`. Build ulang butuh persetujuan eksplisit.
- **Verifikasi in-game:** **belum dilakukan** untuk `v1.0.0-beta`; verifikasi baru teknis (QA pipeline, Tier-1 gate, glossary/DNT, round-trip, checksum). Rilis GitHub: `v1.0.0-beta` (2026-12-30).

Angka status harus diverifikasi lewat CLI/laporan agregat, bukan catatan lama.

## 2. Aturan Wajib

### 2.1 Moderasi provider

- Jangan pernah `Read`/`cat`/`grep` isi dialog mentah ke chat, termasuk
  `work/reports/translation/_pass2_context.txt`, `work/inventory/json/**`, dan
  dump report besar.
- Untuk inspeksi, jalankan skrip lokal yang hanya mencetak jumlah, indeks, status,
  atau hash.
- Jika butuh isi dialog, berhenti dan minta pengguna membukanya di luar chat.

### 2.2 Eksekusi

- Satu runner/wrapper aktif pada satu waktu.
- Selalu pakai `--max-packages`; jangan biarkan runner tanpa batas.
- Jangan hand-edit `work/translation/**/*.jsonl` (patch, review, TM, checkpoint,
  decisions). Gunakan `scripts/review-cli.mjs`.
- Review/import hanya setelah alur: report → OK pengguna → impor.
- Checkpoint ditulis di akhir phase, bukan di tengah chunk.
- Jangan ubah keputusan review yang sudah disepakati.
- Jangan ubah `versions.promptVersion`, glossary, atau `batchLimits` tanpa
  persetujuan.

### 2.3 Biaya dan kuota

- `allowPaidFallback: false`, `autoFallback: false`. Jangan aktifkan fallback
  berbayar.
- Run berbiaya butuh persetujuan eksplisit setelah laporan scope, slot/paket,
  estimasi token, model, dan sisa guard.
- TokenPortal Unlimited: FUP provider 25M token/60 menit dan 600M/hari;
  100M hanyalah cap lokal.
- Hentikan phase bila sisa guard < 5.000.000 token.

### 2.4 Git dan data

- Jangan commit `work/`, `dist/`, `tools/`, `config/paths.local.json`, dump dialog,
  atau aset game.
- Dokumentasi di `docs/` boleh di-commit setelah selesai.
- Jangan commit API key atau file konfigurasi lokal.

## 3. Cara Memeriksa Status

```bash
# Status review (jumlah per prioritas)
node scripts/review-cli.mjs --list --limit 0

# Cek lock aktif
ls work/translation/run.lock

# Tail log wrapper (aman dibaca)
tail -n 40 work/reports/translation/hudskills-phaseA-loop.log

# Ringkasan chunk terakhir: hanya field agregat
node -e "const fs=require('fs');const p=process.argv[1];const s=JSON.parse(fs.readFileSync(p,'utf8').replace(/^\uFEFF/,''));console.log(JSON.stringify({totals:s.totals,haltedReason:s.haltedReason,quota:s.quotaSummary},null,2))" work/reports/translation/hudskills-phaseA-chunk-XXX.json
```

Catatan operasional:

- Ringkasan runner yang ditulis via PowerShell dapat memiliki BOM UTF-8; strip
  `\uFEFF` sebelum `JSON.parse`.
- File report 0 byte berarti invokasi gagal sebelum mencetak ringkasan; error ada
  di `.err.log`.
- Jangan menahan log wrapper dengan `tail -F`/monitor persisten; pada Windows hal
  ini dapat memblokir `Add-Content` sehingga log berhenti bertambah meski runner
  tetap jalan. Gunakan `tail -n` sesekali.
- Angka patch di shard adalah baris, bukan slot unik. Jangan menyimpulkan sisa
  pekerjaan dari jumlah baris saja.

## 4. Kondisi Berhenti yang Diharapkan

Wrapper berhenti bila salah satu terjadi:

- `packagesExecuted=0` atau `packagesPlanned=0` → phase selesai.
- 5 chunk berturut-turut zero-yield.
- 3 siklus gagal (setelah retry + recovery) berturut-turut.
- `haltedReason` terisi (misalnya `ZERO_YIELD_GUARD`, `QUOTA_EXHAUSTED`).
- Sisa guard < 5.000.000 token.

Jika berhenti karena error, jangan restart buta. Periksa `.err.log`, status patch,
dan scope filter terlebih dahulu.

## 5. Penutupan Phase A (sudah dilakukan)

1. Sisa slot `hud_skills` = 1 `skippedEmpty` (bukan target valid).
2. Totals tercatat: 182 paket, 2.446 patch, 307 review; guard 42.968.387/100M.
3. Checkpoint ditulis: `docs/checkpoints/CHECKPOINT_2026-12-14_HUD_SKILLS_PHASE_A.md`.
4. Jangan langsung mulai Phase B; ajukan scope + estimasi dan tunggu persetujuan.
5. Jangan build archive atau memasang mod tanpa persetujuan.

## 6. Keputusan Terbuka

- **Uji in-game `v1.0.0-beta`:** belum dilakukan; pasang `dist/CyberpunkID_Base.archive` + `dist/CyberpunkID_EP1.archive` ke `<GAME_ROOT>/archive/pc/mod/` lalu uji manual.
- **Rilis stabil `v1.0.0` / `v2.0.0`:** menunggu uji in-game lintas area.
- **2.453 patch `needs_human_review` non-aktif:** ter-exclude dari assembly (`excluded_status_needs_human_review`); slot terkait sudah tercakup patch eligible yang lebih baru / patch-equals-source, jadi bukan blocker.
- **Promosi wrapper:** `work/scripts/run-hud-skills-phase.ps1` masih gitignored (opsional).

## 7. Prompt Pembuka untuk Sesi Baru

```text
Baca file berikut sebelum melakukan apa pun:
1. docs/checkpoints/ (file terbaru)
2. docs/panduan/NEXT_SESSION_AGENT.md
3. docs/panduan/RUNNER_WRAPPER_GUIDE.md

Ringkas status terkini secara singkat. Verifikasi angka lewat CLI, bukan catatan
lama. Patuhi aturan moderasi (jangan baca isi dialog mentah ke chat), aturan satu
runner, dan larangan hand-edit JSONL. Tunggu konfirmasi saya sebelum run berbiaya,
build archive, atau mengubah config.
```
