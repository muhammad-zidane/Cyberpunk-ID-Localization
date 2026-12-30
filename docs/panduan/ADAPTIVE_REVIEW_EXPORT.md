# Ekspor Review Adaptif (`export-budget.mjs`)

Dokumen operasional untuk memilih jumlah item per batch review P0–P3 berdasarkan **budget karakter** alih-alih angka tetap 100 item.

> Catatan: helper berada di `work/scripts/export-budget.mjs` (lokal, tidak di-commit — `work/` ter-ignore sesuai aturan sanitasi Git). Dokumen ini menjelaskan cara kerja, pemakaian, dan hasil uji per 2026-12-25.

## 1. Latar Belakang

Batch P1 100 item sebelumnya sangat bervariasi bobotnya:

| Batch | Karakter dump item | Isi |
|---|---:|---|
| 119 | 16.494 | dialog vendor pendek (1–2 baris) |
| 120 | 16.464 | dialog vendor pendek |
| 111 | 33.812 | campuran |
| 114 | 45.461 | codex + transkrip panjang |

Dengan jumlah item tetap 100, batch dialog pendek hanya ±16 ribu karakter (cepat, hampir semua `approved`), sedangkan batch transkrip/codex ±45 ribu karakter sudah berat (dump detail ±360 KB). Budget karakter membuat beban tiap batch lebih rata: item pendek digabung lebih banyak, item panjang dipecah lebih sedikit.

## 2. Cara Kerja

`work/scripts/export-budget.mjs`:

1. Export sampel ke file sementara di OS tmp dengan `review-cli --export --priority <P> --limit 400` (urutan antrean deterministik).
2. Hitung dari sampel:
   - `dialogueShare` = proporsi item yang `entryKey`-nya berada di `\subtitles\` (dialog/skrip);
   - `avgItemChars` = rata-rata `len(sourceText) + len(candidateTranslation)`.
3. Tentukan `effectiveBudget`:
   - `--budget N` jika diberikan manual;
   - `22.000` jika `dialogueShare > 0.5` (dialog perlu jendela konteks ±8 baris, detail dump besar);
   - `30.000` selain itu (label, nama, `SECONDARY_KEY_ONLY`).
4. Jalankan kumulatif `len(sourceText) + len(candidateTranslation)` per item sesuai urutan antrean; berhenti sebelum melewati `effectiveBudget`, dengan batas `--min` (default 40) dan `--max` (default 250).
5. Export final ke `--out` memakai `--limit <chosenCount>` — sampel dan final memakai urutan pending yang sama sehingga slice konsisten.

`review-cli` sendiri tidak diubah; `--export --limit` sudah menerima angka berapa pun (default 200).

## 3. Pemakaian

```bash
node work/scripts/export-budget.mjs \
  --priority P1_INSUFFICIENT_CONTEXT \
  --out work/reports/translation/review-P1-batch123.json
```

Opsi:

| Opsi | Default | Keterangan |
|---|---:|---|
| `--priority` | `P1_INSUFFICIENT_CONTEXT` | Prioritas antrean (`P0_BLOCKED`, `P1_INSUFFICIENT_CONTEXT`, `P2_HIGH_VISIBILITY`, `P3_QA_SAMPLING`) |
| `--out` | (wajib) | Path file batch final |
| `--budget` | `0` (otomatis) | Budget karakter manual; > 0 menimpa heuristik |
| `--min` | `40` | Jumlah item minimum |
| `--max` | `250` | Jumlah item maksimum (juga `sampleLimit` minimal 400) |

Output JSON berisi `chosenCount`, `dialogueShare`, `avgItemChars`, `budgetUsed`, `effectiveBudget`, `limits`.

## 4. Hasil Uji

| Batch | Prioritas | item | dialogueShare | avgItemChars | budgetUsed / effective | Dump item | Detail dump |
|---|---|---:|---:|---:|---:|---:|---:|
| 121 | P1 | 206 | 1.00 | 114 | 21.906 / 22.000 | 34.848 char | 161.729 char |
| 122 | P1 | 181 | 1.00 | 126 | 21.800 / 22.000 | 32.432 char | 319.063 char |

Batch 121 & 122 diproses penuh (draft → koreksi user → import), Tier-1 0 fail, escape 0 mismatch.

## 5. Kapan Menyesuaikan

- **Detail dump membengkak** (mis. batch 122 = 319 KB karena jendela dialog ±8 baris): turunkan `--budget` ke ±18.000–20.000 atau tambahkan `--max 150` untuk batch dialog berat.
- **Batch nama/label pendek** (`SECONDARY_KEY_ONLY`, tanpa dialog): budget otomatis 30.000 dan `--max` boleh dinaikkan ke 300–400 bila ingin lebih cepat.
- **P2/P3**: perhatikan proporsi item dialog; heuristic sudah membedakan via `entryKey` `\subtitles\`.

## 6. Batasan

- Budget hanya menghitung panjang teks item (`sourceText` + `candidateTranslation`), belum memperhitungkan ukuran konteks dialog/bundle di detail dump (terlihat dari batch 122). Jika ingin presisi lebih, bisa mengukur `review-P1-batchN-context.json` setelah context dibangun dan memecah batch bila terlalu besar.
- Alat ini tidak menyentuh `decisions.jsonl`, antrean, atau patch shard; hanya memilih slice export lewat `review-cli`.
- `work/` bukan bagian commit (aturan sanitasi Git proyek).
