# Panduan Runner & Wrapper

Dokumen ini menjelaskan cara menjalankan, memantau, dan memulihkan pipeline terjemahan
Cyberpunk 2077 di proyek ini. Fokusnya adalah pembagian tugas antara **runner** dan
**wrapper**, artefak yang dihasilkan, serta aturan berhenti yang aman.

> Dokumen ini tidak memuat API key, path pribadi, isi dialog, atau aset game.
> Jangan pernah menyalin isi dialog mentah ke chat/log/report.

## 1. Ringkasan

| Komponen | Peran | Lokasi |
|---|---|---|
| Runner | Satu eksekusi pipeline: memilih paket, memanggil provider, menulis patch/checkpoint/review, lalu keluar. | `scripts/run-translation-pipeline.mjs` |
| Orkestrator | Mesin inti: grouping, prompt, adapter, QA, TM, review, quota. | `scripts/lib/translation-orchestrator.mjs` |
| Wrapper | Loop operasional: menjalankan runner per chunk, retry, recovery, guard, dan stop condition. | `work/scripts/run-hud-skills-phase.ps1` (lokal, gitignored) |
| Review CLI | Antrean review dan impor keputusan manusia. | `scripts/review-cli.mjs` |

**Runner bukan pengganti wrapper.** Runner berhenti pada error pertama yang fatal
(misalnya output provider tidak valid). Wrapper yang mengulang, mengecilkan paket,
dan memutuskan kapan fase berhenti.

## 2. Runner

### 2.1 Perintah dasar

```bash
node scripts/run-translation-pipeline.mjs \
  --provider=tokenportal \
  --model=deepseek-v4-flash-unli \
  --skip-already-patched \
  --max-entries 15 \
  --max-packages 25 \
  --max-zero-yield-packages 5 \
  --resume
```

Semua flag juga menerima bentuk `--flag=nilai`, kecuali flag boolean.

### 2.2 Flag penting

| Flag | Fungsi |
|---|---|
| `--dry-run` | Menghitung paket/slot/token tanpa memanggil provider. Estimasi output sering lebih rendah dari aktual. |
| `--provider`, `--model` | Memilih provider dan model dari `config/translation-pipeline.json`. |
| `--preset` | Memakai filter preset, misalnya `hud_skills`, `ui_core`, `q004_evelyn`. |
| `--shard` | Membatasi ke satu shard patch, misalnya `onscreen_active` atau `base__quest_main.jsonl`. |
| `--wave` | Membatasi wave produksi (`wave1_ui_systems`, `wave2_main_quest`, dst.). |
| `--category` | Membatasi kategori inventory, misalnya `needs_review_unkeyed`. |
| `--path-include`, `--path-exclude` | Filter path resource game. |
| `--max-entries N` | Batas atas item per paket. Tidak boleh melebihi `batchLimits` untuk kategori terkait. |
| `--max-packages N` | Batas paket yang dieksekusi dalam satu invokasi. Ini yang membuat runner berhenti secara terkendali. |
| `--max-zero-yield-packages N` | Guard agar loop berhenti bila N paket berturut-turut tidak menghasilkan patch/review. |
| `--skip-already-patched` | Melewati slot yang sudah punya patch resolved **atau** patch emitted yang cocok (`entryKey::field` + `expectedOldSha256`). |
| `--resume` / `--no-resume` | Menggunakan atau mengabaikan checkpoint. Default `--resume`. |
| `--max-tokens`, `--max-requests` | Batas kumulatif quota guard lokal untuk invokasi tersebut. |

### 2.3 Preset dan filter

Preset didefinisikan di `config/translation-pipeline.json` pada `playablePresets`.
Contoh `hud_skills`:

```json
{
  "shardFilter": "onscreen_active",
  "secondaryKeyPrefixes": [
    "Gameplay-RPG",
    "Gameplay-InputHints",
    "Gameplay-QuickHacks",
    "Gameplay-StatusEffects",
    "Gameplay-Devices",
    "Gameplay-Gadgets",
    "Gameplay-Crafting",
    "Gameplay-Achievements",
    "Gameplay-Misc",
    "Gameplay-PhotoMode",
    "Gameplay-Scanning",
    "Gameplay-Locations",
    "Gameplay-Housing",
    "Gameplay-E3Specific",
    "Gameplay-Tokens",
    "Gameplay-Player",
    "Gameplay-Cyberware"
  ]
}
```

Batas paket per kategori ada di `batchLimits`:

| Kategori | `maxEntries` |
|---|---:|
| `dialogue_conversational` | 25 |
| `dialogue_voiceset` | 35 |
| `onscreen_journal_lore` | 15 |
| `onscreen_items_equipment` | 20 |
| `onscreen_ui_systems` | 35 |
| `onscreen_credits` | 50 |
| `low_context_or_ambiguous` | 15 |

`--max-entries` hanya menurunkan batas; nilai di atas batas kategori akan ditolak.
Untuk model dengan `maxOutputTokens: 4096`, paket 15 item masih bisa terpotong pada
konten panjang; gunakan recovery 10 item.

### 2.4 Alur satu invokasi

1. Membaca config, glossary, shard bundle, checkpoint, patch, dan review.
2. Menentukan slot yang belum resolved (dan belum emitted bila `--skip-already-patched`).
3. Mengelompokkan slot menjadi paket sesuai `batchLimits` dan filter.
4. Mengirim paket ke provider (OpenAI-compatible, Gemini, atau Anthropic).
5. Menjalankan Tier 1/Tier 2 QA, menulis patch, checkpoint, review item, dan audit.
6. Berhenti setelah `--max-packages`, guard zero-yield, quota, atau error fatal.

Ringkasan akhir ditulis ke stdout sebagai JSON. Wrapper mengarahkan stdout ke file
`work/reports/translation/*.json`, sehingga file report yang valid harus berisi JSON
lengkap. File 0 byte berarti proses gagal sebelum sempat mencetak ringkasan.

### 2.5 Artefak dan status

| Artefak | Lokasi | Catatan |
|---|---|---|
| Patch shard | `work/translation/patches/*.jsonl` | Append-only; status: `qa_passed`, `needs_human_review`, `human_approved`, `keep_english`. |
| Checkpoint | `work/translation/checkpoints/checkpoints.jsonl` | Untuk resume; jangan diedit manual. |
| Review queue | `work/translation/reviews/review-queue.jsonl` | Item pending. |
| Keputusan review | `work/translation/reviews/decisions.jsonl` | Sumber kebenaran keputusan manusia. |
| TM | `work/translation/tm/tm-ledger.jsonl` | Termasuk `human_override`. |
| Audit | `work/translation/audit/audit-log.jsonl` | Event operasional. |
| Lock | `work/translation/run.lock` | Mencegah dua runner aktif. |
| Report eksekusi | `work/reports/translation/*.json` | Ringkasan `totals`, `byCategory`, `quotaSummary`. |

### 2.6 Report yang perlu diperiksa

Field minimum setelah satu chunk:

- `totals.packagesPlanned`, `totals.packagesExecuted`
- `totals.actualPatched`, `totals.actualReviewEnqueued`
- `totals.skippedAlreadyPatched`
- `totals.zeroYieldPackages`
- `haltedReason`, `haltedDetail`
- `quotaSummary["tokenportal::deepseek-v4-flash-unli"].remainingTokens`
- `waveReconciliation.reconciliationPassed`

Jangan menyalin isi `items`, `sourceText`, atau `translation` ke chat. Untuk audit,
cetak hanya jumlah, indeks, status, atau hash.

## 3. Wrapper

### 3.1 Peran

Wrapper `work/scripts/run-hud-skills-phase.ps1` menjalankan runner berulang per
chunk 25 paket. Wrapper ini lokal dan tidak di-commit. Jika hilang, perilakunya
harus direplikasi dengan perintah runner di §2.1 dan aturan retry di §3.3.

Parameter:

```powershell
.\work\scripts\run-hud-skills-phase.ps1 -Phase A
.\work\scripts\run-hud-skills-phase.ps1 -Phase B
```

- **Phase A:** `--preset hud_skills` (skill, HUD gameplay, cyberware).
- **Phase B:** `--category needs_review_unkeyed` (HUD unkeyed, termasuk quest tracker).

### 3.2 Perilaku loop

1. Menunggu `work/translation/run.lock` hilang sebelum mulai.
2. Menjalankan runner `--max-packages 25` per chunk.
3. Menulis log ke `work/reports/translation/hudskills-phase{A|B}-loop.log`.
4. Menyimpan stdout/stderr per percobaan ke
   `hudskills-phase{A|B}-chunk-NNN-<stamp>[.attemptN].json` dan `.err.log`.
5. Melanjutkan chunk berikutnya selama ada paket dan tidak ada stop condition.

### 3.3 Retry dan recovery

| Kondisi | Aksi |
|---|---|
| Runner exit nonzero | Retry hingga 4 percobaan; jeda 60s, 120s, 180s. |
| 4 percobaan gagal | Recovery dengan `--max-entries 10`, hingga 2 percobaan. |
| Recovery berhasil | Lanjut chunk berikutnya; failure streak direset. |
| Recovery gagal | Failure streak +1; 3 siklus gagal berturut-turut → phase berhenti. |
| `packagesExecuted=0` atau `packagesPlanned=0` | Phase dianggap selesai. |
| 5 chunk berturut-turut zero-yield | Phase berhenti. |
| Sisa guard < 5.000.000 token | Phase berhenti. |
| `haltedReason` terisi | Phase berhenti. |

Recovery 10 item adalah respons baku untuk error
`Provider returned non-JSON translation content` yang disebabkan output 4096 token
terpotong, bukan indikasi kehabisan kuota.

### 3.4 Log yang aman dipantau

```bash
tail -n 30 work/reports/translation/hudskills-phaseA-loop.log
```

Baris log hanya berisi timestamp, status chunk, jumlah paket/patch/review, dan sisa
guard. Log ini aman dibaca. File report JSON juga aman selama hanya field agregat
yang dicetak.

## 4. Kuota, biaya, dan guard

- Guard lokal TokenPortal: `maxTotalTokens: 100000000` (100M). Ini **bukan** batas
  provider.
- FUP provider: 25M token/60 menit, 600M token/hari, 2 concurrent per model.
- `maxOutputTokens: 4096`, `timeoutMs: 180000`.
- Model default operasional: `deepseek-v4-flash-unli` dengan `reasoning_effort: none`.
- Jangan mengaktifkan paid fallback. Kebijakan proyek: `allowPaidFallback: false`,
  `autoFallback: false`.

Sebelum run berbiaya baru, laporkan: scope, jumlah slot/paket, estimasi token,
provider/model, dan sisa guard. Tunggu persetujuan eksplisit.

## 5. Aturan review dan integritas data

- Jangan edit `work/translation/**/*.jsonl` secara manual.
- Review selalu melalui CLI: export → laporan → OK pengguna → import.
- Jangan mengimpor batch yang belum disetujui.
- Jangan mengubah keputusan review yang sudah disepakati.
- Jangan mengubah `versions.promptVersion`, glossary, atau batch limits tanpa
  persetujuan.
- Jangan commit `work/`, `dist/`, `tools/`, `config/paths.local.json`, dump dialog,
  atau aset game.

Perintah review yang aman:

```bash
node scripts/review-cli.mjs --list --limit 0
node scripts/review-cli.mjs --export work/reports/translation/review-batch.json --limit 100
node scripts/review-cli.mjs --import work/reports/translation/review-batch.json
```

## 6. Troubleshooting

| Gejala | Penyebab umum | Tindakan |
|---|---|---|
| `Provider returned non-JSON translation content` | Output 4096 token terpotong | Retry, lalu recovery `--max-entries 10`. |
| Report 0 byte, exit 1 | Runner gagal sebelum mencetak summary | Baca `.err.log`; jangan menganggap chunk sukses. |
| `Active run lock present` | Runner/wrapper lain masih hidup | Tunggu lock hilang; jangan hapus lock manual. |
| `exceeds configured batchLimits` | `--max-entries` terlalu besar | Turunkan ke batas kategori. |
| Zero-yield berulang | Filter tidak cocok atau semua sudah patched | Cek `skippedAlreadyPatched`, `--list`, dan scope; jangan restart buta. |
| Guard menipis | Akumulasi token | Hentikan phase; laporkan sisa guard sebelum lanjut. |
| Log loop berhenti bertambah, tetapi proses tetap jalan | `tail -F`/monitor menahan file log sehingga `Add-Content` gagal | Hentikan monitor, cek file `.err.log` per attempt; log akan pulih. |

## 7. Checklist sebelum menjalankan phase baru

1. Baca checkpoint terbaru di `docs/checkpoints/`.
2. Verifikasi status dengan CLI, bukan catatan lama.
3. Pastikan tidak ada `work/translation/run.lock`.
4. Tentukan scope, jumlah slot/paket, model, dan estimasi token.
5. Minta persetujuan bila run berbiaya atau mengubah config.
6. Jalankan satu runner/wrapper saja.
7. Pantau log per chunk; catat patch/review/guard.
8. Di akhir phase: verifikasi angka, tulis checkpoint, lalu berhenti.
