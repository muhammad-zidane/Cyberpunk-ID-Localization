# Panduan Sesi Agent Berikutnya

Baca dokumen ini sebelum melakukan apa pun di proyek Cyberpunk-ID-Localization.
Dokumen ini merangkum kondisi terakhir, aturan wajib, dan langkah lanjutan.
Untuk detail teknis runner/wrapper, lihat `docs/panduan/RUNNER_WRAPPER_GUIDE.md`.

> Dokumen operasional. Tidak memuat API key, path pribadi, isi dialog, atau aset game.

## 1. Status Proyek (per 2026-12-14)

- **Mode kerja:** TRANSLATION-FIRST. Review ditunda, bukan dibatalkan.
- **Phase A (`hud_skills`):** **selesai** 2026-12-14. 5.319/5.320 entry ter-patch,
  1 `skippedEmpty`; 2.446 patch, 307 review, 182 paket. Detail di
  `docs/checkpoints/CHECKPOINT_2026-12-14_HUD_SKILLS_PHASE_A.md`.
- **Phase B (`needs_review_unkeyed`):** antre, belum dimulai. Perkiraan 15.400 slot,
  1.144 paket, dan ±4.320 item review P1. Butuh persetujuan sebelum dijalankan.
- **Review backlog:** 966 pending (P0 14 / P1 222 / P2 589 / P3 141) per akhir
  Phase A. Pass-2 100 item (i100–199) sudah diekspor tetapi **diparkir**; jangan
  impor tanpa persetujuan.
- **Full game:** belum disetujui. Guard lokal 100M token; perkiraan full game
  131.888 slot / 9.564 paket / ±50–55M token / 5–7 hari. Jangan mulai.
- **Build archive aktif:** `asm_aa88cac1` (v7.4). Build ulang butuh persetujuan
  eksplisit. Uji in-game belum diklaim lulus.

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

- **Phase B:** belum disetujui. Perlu keputusan scope dan biaya.
- **Promosi wrapper:** `work/scripts/run-hud-skills-phase.ps1` masih gitignored.
  Jika ingin dipakai jangka panjang, perlu dipindah ke lokasi tracked
  (mis. `scripts/` atau `tools/`) atas persetujuan pengguna.
- **Review backlog 966:** masih diparkir, termasuk 14 P0. Perlu rencana batch P2/P3
  dan QA sampel P3, plus keputusan apakah 14 P0 didahulukan.
- **Build archive + uji in-game:** belum dijadwalkan.
- **Commit dokumentasi:** `config/translation-pipeline.json` masih WIP (preset
  `hud_skills` belum di-commit). Putuskan apakah preset dan dokumen baru ikut
  di-commit.

## 7. Prompt Pembuka untuk Sesi Baru

```text
Baca file berikut sebelum melakukan apa pun:
1. docs/checkpoints/ (file terbaru)
2. docs/panduan/NEXT_SESSION_AGENT.md
3. docs/panduan/RUNNER_WRAPPER_GUIDE.md

Ringkas status terkini secara singkat. Verifikasi angka lewat CLI, bukan catatan
lama. Patuhi aturan moderasi (jangan baca isi dialog mentah ke chat), aturan satu
runner, dan larangan hand-edit JSONL. Tunggu konfirmasi saya sebelum run berbiaya,
build archive, mengubah config, atau memulai Phase B/full game.
```
